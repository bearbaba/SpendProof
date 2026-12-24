'use client';

import { GraphEvidence } from './graph-evidence';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowRight, ArrowUpRight, BookOpen, Check, CheckCircle2,
  ChevronRight, ClipboardCheck, Code2, Copy, Download, ExternalLink,
  FileCheck2, Fingerprint, FlaskConical, Globe2, Info, LayoutDashboard,
  LoaderCircle, LockKeyhole, Play, ReceiptText, Shield, ShieldAlert,
  ShieldCheck, Sparkles, Wallet, XCircle, Zap
} from 'lucide-react';
import { cents, evaluate, type Decision, type Proposal, type ServAssessment } from '../lib/policy';
import { BudgetLedger, MemoryLedgerStore, applyLedgerCheck } from '../lib/ledger';
import { buildKiteSteps, evaluateCatalogReview, defaultKiteSafety, type CatalogReview, type KiteSafety } from '../lib/kite';
import type { GraphReceipt } from '../lib/countertrace';
import type { DecisionRecord } from '../lib/attestation';
import type { AuditEntry } from '../lib/audit-chain';
import { getHandoffState } from '../lib/handoff-readiness';
import { emptyObservation, reconcileObservation, type PaymentObservation } from '../lib/reconciliation';
import { ip402Candidate, IP402_CATALOG_SERVICE_ID } from '../lib/ip402-candidate';

type Area = 'workspace'|'audit'|'passport';
type CaseId = 'within'|'over'|'missing'|'ip402';
type Report = {
  createdAt: string; mode: 'local-policy'|'serv-live'|'policy';
  proposal: Proposal; policy: Decision; serv: ServAssessment|null;
  paymentExecuted: false; model?: string; attestation?: DecisionRecord|null; countertrace?:GraphReceipt; auditChain?:AuditEntry;
};

const cases: Record<CaseId, { label:string; sub:string; proposal:Proposal }> = {
  ip402: {
    label:'IP402 · GeoIP', sub:'Real x402 catalog candidate · unpaid',
    proposal:ip402Candidate,
  },
  within: {
    label:'Within budget', sub:'Requires manual verification',
    proposal:{
      task:'Retrieve one current weather dataset for a Tokyo travel report.',
      provider:'Sample Weather API (illustrative)',
      endpoint:'https://weather.example.org/api/current',
      evidenceUrl:'https://weather.example.org/pricing',
      amountUsd:0.25, budgetUsd:1, perTxUsd:0.5, remainingUsd:0.75,
      method:'GET', supportsX402:true,
    },
  },
  over: {
    label:'Over spending cap', sub:'Should block immediately',
    proposal:{
      task:'Retrieve one current weather dataset for a Tokyo travel report.',
      provider:'Sample Weather API (illustrative)',
      endpoint:'https://weather.example.org/api/current',
      evidenceUrl:'https://weather.example.org/pricing',
      amountUsd:1.25, budgetUsd:1, perTxUsd:0.5, remainingUsd:0.75,
      method:'GET', supportsX402:true,
    },
  },
  missing: {
    label:'Missing evidence', sub:'Should block before reasoning',
    proposal:{
      task:'Retrieve one current weather dataset for a Tokyo travel report.',
      provider:'Sample Weather API (illustrative)',
      endpoint:'https://weather.example.org/api/current',
      evidenceUrl:'',
      amountUsd:0.25, budgetUsd:1, perTxUsd:0.5, remainingUsd:0.75,
      method:'GET', supportsX402:true,
    },
  },
};

function usd(value: number) {
  return new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:2}).format(Number.isFinite(value)?value:0);
}
function BrandMark({ small=false }:{small?:boolean}) {
  return <span className={'brand-mark'+(small?' small':'')} aria-hidden="true">
    <ShieldCheck size={small?18:23} strokeWidth={2.3}/>
  </span>;
}
function Dot({ ok }:{ok:boolean}) {
  return <span className={'state-dot '+(ok?'good':'bad')} aria-hidden="true"/>;
}

export default function Page() {
  const [area,setArea] = useState<Area>('workspace');
  const [servMode,setServMode] = useState<'unknown'|'disabled'|'live-enabled-unverified'>('unknown');
  const [countertraceMode,setCountertraceMode]=useState('disabled');
  const [ownerApproval,setOwnerApproval]=useState('');
  const [serverReviewCap,setServerReviewCap] = useState<number|null>(null);
  const [caseId,setCaseId] = useState<CaseId>('within');
  const [proposal,setProposal] = useState<Proposal>(cases.within.proposal);
  const [report,setReport] = useState<Report|null>(null);
  const [busy,setBusy] = useState(false);
  const [access,setAccess] = useState('');
  const [error,setError] = useState('');
  const [copied,setCopied] = useState('');
  const [notifications,setNotifications] = useState('');
  const [verification,setVerification] = useState<'idle'|'checking'|'verified'|'invalid'>('idle');
  const verificationNonce = useRef(0);
  const localLedger = useRef<BudgetLedger|null>(null);
  if(localLedger.current===null) localLedger.current=new BudgetLedger(new MemoryLedgerStore());
  const [localLedgerTotal,setLocalLedgerTotal]=useState(0);
  const analysisNonce = useRef(0);
  const analysisAbort = useRef<AbortController|null>(null);
  const [clockMs,setClockMs] = useState(()=>Date.now());
  useEffect(()=>{
    const id=window.setInterval(()=>setClockMs(Date.now()),15_000);
    return ()=>window.clearInterval(id);
  },[]);
  const [observation,setObservation] = useState<PaymentObservation>({...emptyObservation});
  const [kiteSafety,setKiteSafety] = useState<KiteSafety>({...defaultKiteSafety});
  const [catalogReview,setCatalogReview] = useState<CatalogReview>({
    serviceId:'', endpoint:'', priceUsd:0, userConfirmed:false,
  });
  useEffect(()=>{
    let active=true;
    fetch('/api/status',{cache:'no-store'})
      .then(r=>r.ok?r.json():null)
      .then(data=>{
        if(active){
          setServMode(data?.servMode==='live-enabled-unverified'?'live-enabled-unverified':'disabled');
          setCountertraceMode(data?.countertraceMode==='configured-unverified'?'configured-unverified':data?.countertraceMode==='configuration-required'?'configuration-required':'disabled');
          setServerReviewCap(
            typeof data?.serverReviewMaxUsd==='number' && Number.isFinite(data.serverReviewMaxUsd)
              ? data.serverReviewMaxUsd : null
          );
        }
      }).catch(()=>{if(active)setServMode('disabled');});
    return()=>{active=false;};
  },[]);

  const policy = useMemo(()=>evaluate(proposal),[proposal]);
  const displayedPolicy=report?.policy??policy;
  const passed = displayedPolicy.checks.filter(c=>c.passed).length;
  const graphDecision=report?.countertrace?.audit.decision;
  const isBlocked=displayedPolicy.verdict==='BLOCK'||graphDecision==='BLOCK'||report?.serv?.recommendation==='DENY'||report?.serv?.risk==='high';
  const reviewTitle=isBlocked?'Request blocked':graphDecision==='REVIEW'?'Evidence needs review':report?.attestation?'Signed review available':report?'Local review complete':'Ready to review';
  const reviewDetail=isBlocked?'Resolve the failed controls before moving forward.':graphDecision==='REVIEW'?'COUNTERTRACE found evidence gaps. A signed risk review has not been issued.':report?.attestation?'Verify the signed record in Audit before the Kite handoff.':report?'Local checks are complete. Provider verification and human authorization are still required.':'Choose a sample or edit the request. Run a free check to create an audit.';
  function navigate(next:Area){setArea(next);window.scrollTo({top:0,behavior:'instant'});}
  const handoffState = getHandoffState(report,proposal,verification,clockMs);
  const servApproved = handoffState==='READY' && report?.proposal.method==='GET';
  const catalogChecks = useMemo(()=>evaluateCatalogReview(proposal,catalogReview),[proposal,catalogReview]);
  const catalogReady = catalogChecks.every(check=>check.passed);
  const canCreateSession = servApproved && catalogReady && kiteSafety.allowanceReviewed;
  const canHandoff = canCreateSession && kiteSafety.activeSessionConfirmed;
  const commands = useMemo(()=>buildKiteSteps(proposal,catalogReview,servApproved,kiteSafety),[proposal,catalogReview,servApproved,kiteSafety]);
  const reconciliation = useMemo(()=>reconcileObservation(proposal,catalogReview,observation),[proposal,catalogReview,observation]);

  function invalidatePendingAnalysis() {
    analysisNonce.current+=1;
    analysisAbort.current?.abort();
    analysisAbort.current=null;
    setBusy(false);
  }
  function update<K extends keyof Proposal>(key:K,value:Proposal[K]) {
    invalidatePendingAnalysis();
    setOwnerApproval('');
    setProposal(v=>({...v,[key]:value}));
    setObservation({...emptyObservation});
    setCatalogReview(v=>({...v,userConfirmed:false}));
    setKiteSafety({...defaultKiteSafety});
    verificationNonce.current+=1;
    setReport(null);setVerification('idle');setError('');setNotifications('');
  }
  function selectCase(id:CaseId) {
    invalidatePendingAnalysis();
    setOwnerApproval('');
    setCaseId(id);setProposal({...cases[id].proposal});
    setObservation({...emptyObservation});
    setCatalogReview({serviceId:'',endpoint:'',priceUsd:0,userConfirmed:false});
    setKiteSafety({...defaultKiteSafety});
    verificationNonce.current+=1;
    setVerification('idle');setReport(null);setError('');setNotifications('');
    setArea('workspace');
  }
  function changeCatalog<K extends keyof CatalogReview>(key: K, value: CatalogReview[K]) {
    setCatalogReview(v=>({...v,[key]:value,userConfirmed:key==='userConfirmed'?Boolean(value):false}));
    setKiteSafety({...defaultKiteSafety});
    setObservation({...emptyObservation});
  }
  function localCheck() {
    invalidatePendingAnalysis();
    setKiteSafety({...defaultKiteSafety});
    setObservation({...emptyObservation});
    verificationNonce.current+=1;
    setVerification('idle');
    // Local, unverified demo ledger: repeated checks accumulate against the
    // task budget in this tab only, so split payments visibly hard-BLOCK.
    // It proves the mechanism, not any server-side enforcement.
    let checked=evaluate(proposal);
    const amountCents=cents(proposal.amountUsd), capCents=cents(proposal.budgetUsd);
    if(checked.verdict!=='BLOCK' && amountCents!==null && capCents!==null){
      const reservation=localLedger.current!.reserve({
        ownerId:'local-demo',scope:'local-demo-budget',capCents,amountCents,
        idempotencyKey:'local-'+crypto.randomUUID(),
      });
      checked=applyLedgerCheck(checked,reservation,'local tab memory (unverified demo)');
      if(reservation.status==='RESERVED') localLedger.current!.commit(reservation.entry!.idempotencyKey);
      setLocalLedgerTotal(localLedger.current!.totalCents('local-demo','local-demo-budget'));
    }
    setReport({createdAt:new Date().toISOString(),mode:'local-policy',proposal:{...proposal},policy:checked,serv:null,paymentExecuted:false});
    setError('');
  }
  async function liveAnalysis() {
    if(busy) return;
    if(!access.trim()){setError('Enter the project access code to enable a real SERV request.');return;}
    if(!ownerApproval.trim()){setError('Paste a signed owner approval token (npm run approve:owner). Self-declared approval is not accepted on the live path.');return;}
    const nonce=++analysisNonce.current;
    analysisAbort.current?.abort();
    const controller=new AbortController();
    analysisAbort.current=controller;
    const submittedProposal={...proposal};
    verificationNonce.current+=1;
    setVerification('idle');
    setBusy(true);setError('');setReport(null);setKiteSafety({...defaultKiteSafety});
    try{
      const response=await fetch('/api/analyze',{
        method:'POST',
        headers:{'Content-Type':'application/json','x-spendproof-access':access,'x-spendproof-owner-approval':ownerApproval.trim()},
        body:JSON.stringify({proposal:submittedProposal,idempotencyKey:'ui-'+crypto.randomUUID()}),
        signal:controller.signal,
      });
      const data=await response.json();
      // A response for an edited or replaced purchase must never reach the UI.
      if(nonce!==analysisNonce.current) return;
      if(!response.ok) throw Error(typeof data.error==='string'?data.error:'SERV is unavailable.');
      if(!data.policy || !['BLOCK','REVIEW'].includes(data.policy.verdict)) throw Error('Unexpected response format.');
      setReport({createdAt:new Date().toISOString(),mode:data.mode,proposal:submittedProposal,policy:data.policy,serv:data.serv||null,paymentExecuted:false,model:data.model,attestation:data.attestation||null,countertrace:data.countertrace,auditChain:data.auditChain});
      setVerification('idle');
    }catch(e){
      if(nonce===analysisNonce.current && !(e instanceof Error && e.name==='AbortError')){
        setError(e instanceof Error?e.message:'Unable to contact SERV.');
      }
    }finally{
      if(nonce===analysisNonce.current){
        setBusy(false);
        analysisAbort.current=null;
      }
    }
  }
  async function verifyAttestation() {
    if(!report?.attestation)return;
    const nonce=++verificationNonce.current;
    setVerification('checking');
    try {
      const response=await fetch('/api/verify',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({attestation:report.attestation,proposal:report.proposal,policy:report.policy,serv:report.serv,countertrace:report.countertrace,auditChain:report.auditChain}),
      });
      const data=await response.json();
      if(nonce===verificationNonce.current) setVerification(response.ok && data.authentic===true?'verified':'invalid');
    }catch{
      if(nonce===verificationNonce.current) setVerification('invalid');
    }
  }

  function openWorkspace() {
    setArea('workspace');
    window.requestAnimationFrame(()=>{
      document.getElementById('decision-workspace')?.scrollIntoView({behavior:'smooth',block:'start'});
    });
  }
  async function copy(value:string,id:string) {
    try{await navigator.clipboard.writeText(value);setCopied(id);}
    catch{setNotifications('Clipboard was blocked. Select the command and copy it manually.');}
  }
  async function exportAudit() {
    if(!report)return;
    const evidenceFetched=report.policy.checks.some(c=>c.id==='evidence_fetch'&&c.passed);
    const body={schema:'spendproof.audit.v2',...report,evidenceUrlVerification:evidenceFetched?'fetched-by-server':'unverified',evidenceUrlNote:evidenceFetched?'The server fetched the supporting evidence URL and recorded its size and SHA-256 in the evidence_fetch check. Its authenticity was not verified.':'The supporting evidence URL was checked for presence and format only. Its content and authenticity were not verified.',externalObservation:reconciliation.outcome==='NOT_RECORDED'?null:{observation,reconciliation,source:'USER_ENTERED',coveredByServerSignature:false},explanation:'Local SHA-256 is only a local checksum. The HMAC signs the purchase intent, policy and SERV assessment, NOT the user-entered Kite evidence. Neither proves a payment.'};
    const canonical=JSON.stringify(body);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical));
    const checksum=Array.from(new Uint8Array(bytes)).map(x=>x.toString(16).padStart(2,'0')).join('');
    const blob=new Blob([JSON.stringify({...body,checksumSha256:checksum},null,2)],{type:'application/json'});
    const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download='spendproof-audit-'+Date.now()+'.json';
    link.click();URL.revokeObjectURL(link.href);
  }

  return <div className="application premium-shell">
    <aside className="sidebar">
      <div className="brand"><BrandMark/><span>Spend<span className="brand-accent">Proof</span></span></div>
      <div className="side-caption">AGENT SPENDING CONTROL</div>
      <nav className="sidebar-nav" aria-label="Main navigation">
        <div className="nav-group-label">WORKSPACE</div>
        <button className={'nav-item '+(area==='workspace'?'selected':'')} aria-current={area==='workspace'?'page':undefined} onClick={()=>navigate('workspace')}><LayoutDashboard size={18}/> Review request <span className="nav-index">01</span></button>
        <button className={'nav-item '+(area==='audit'?'selected':'')} aria-current={area==='audit'?'page':undefined} onClick={()=>navigate('audit')}><FileCheck2 size={18}/> Audit & verify <span className="nav-index">02</span></button>
        <button className={'nav-item '+(area==='passport'?'selected':'')} aria-current={area==='passport'?'page':undefined} onClick={()=>navigate('passport')}><Wallet size={18}/> Kite handoff <span className="nav-index">03</span></button>
        <div className="nav-group-label second">DEVELOPERS</div>
        <a className="nav-item nav-link" target="_blank" rel="noreferrer" href="https://github.com/bearbaba/SpendProof/blob/main/docs/COUNTERTRACE.md"><Code2 size={18}/> Graph integration <ArrowUpRight className="nav-chevron" size={15}/></a>
        <a className="nav-item nav-link" target="_blank" rel="noreferrer" href="https://docs.gokite.ai/passport/payments"><BookOpen size={18}/> Kite documentation <ArrowUpRight className="nav-chevron" size={15}/></a>
      </nav>
      <div className="sidebar-bottom">
        <div className="system-box"><div className="system-head"><span className="pulse-dot"/> System integrity</div><strong>Policy engine ready</strong><span>{servMode==='live-enabled-unverified'?'SERV configured · not yet verified':servMode==='unknown'?'Checking server mode…':'SERV disabled · local policy only'}</span><span>{serverReviewCap!==null?'Server signing cap: '+usd(serverReviewCap)+' per purchase':'Server signing cap unavailable'}</span></div>
        <div className="side-profile"><BrandMark small/><div><strong>Builder workspace</strong><span>Hackathon 02 · public demo</span></div><span className="side-more">•••</span></div>
      </div>
    </aside>

    <main className="main">
      <header className="topbar">
        <div className="crumb"><span>Products</span><ChevronRight size={14}/><span>SpendProof</span><ChevronRight size={14}/><strong>{area==='workspace'?'Review':area==='passport'?'Authorize':'Verify & audit'}</strong></div>
        <div className="top-actions"><span className="top-tag"><span className="mini-pulse"/> Policy-first build</span><a href="https://github.com/bearbaba/SpendProof" target="_blank" rel="noreferrer" className="github-link">GitHub <ArrowUpRight size={15}/></a></div>
      </header>

      <div className="content">
        <section className="workspace-masthead">
          <div><div className="eyebrow"><span className="eyebrow-line"/> EVIDENCE BEFORE EXECUTION</div><h1>{area==='workspace'?'Review agent spending':area==='audit'?'Decision audit':'Kite authorization'}</h1><p>{area==='workspace'?'Know what an agent wants to buy, why it needs it, and whether it fits your policy.':area==='audit'?'Inspect the exact decision record and verify its integrity.':'Prepare a human-approved payment session. SpendProof never transfers funds.'}</p></div>
          <div className="mode-status"><span className="mode-light"/><div><strong>{servMode==='live-enabled-unverified'?'Live review configured':servMode==='unknown'?'Checking status':'Free demo mode'}</strong><small>{countertraceMode==='configured-unverified'?'Graph configured · not yet verified':'No automatic transfers'}</small></div></div>
        </section>
        <nav className="compact-journey" aria-label="Review workflow">
          {([{id:'workspace' as Area,n:'01',label:'Review',sub:'Request & limits'},{id:'audit' as Area,n:'02',label:'Verify',sub:'Audit & evidence'},{id:'passport' as Area,n:'03',label:'Authorize',sub:'Kite handoff'}]).map(step=><button key={step.id} className={area===step.id?'active':''} aria-current={area===step.id?'step':undefined} onClick={()=>navigate(step.id)}><span>{step.n}</span><div><strong>{step.label}</strong><small>{step.sub}</small></div><ChevronRight size={16}/></button>)}
        </nav>
        {area==='workspace' && <GraphEvidence/>}
        {area==='workspace'&&<div className="quickstart" role="note"><div><FlaskConical size={19}/><span><strong>Explore SpendProof without a wallet or API key</strong><small>Pick a sample below. Illustrative providers are not payable merchants.</small></span></div><button className="btn-outline" onClick={()=>{selectCase('within');openWorkspace();}}>Try the demo <ArrowRight size={15}/></button></div>}
        {area==='workspace' && <>
          <div id="decision-workspace" className="workspace-anchor"/>
          <div className="workspace-grid">
            <section className="panel input-panel">
              <div className="panel-header"><div className="panel-title"><span className="panel-icon"><ClipboardCheck size={19}/></span><div><h3>Purchase request</h3><p>Describe the purchase and set its limits.</p></div></div><span className="panel-label">INPUT</span></div>
              <div className="preset-heading">START WITH A SAMPLE <span>Or edit the request below</span></div>
              <div className="preset-grid">
                {(Object.entries(cases) as [CaseId,typeof cases[CaseId]][]).filter(([id])=>id!=='ip402').map(([id,entry])=><button key={id} className={'preset '+(caseId===id?'active':'')} onClick={()=>selectCase(id)}><span className="preset-top">{id==='within'?<CheckCircle2 size={16}/>:id==='over'?<ShieldAlert size={16}/>:<Info size={16}/>} {entry.label}</span><span>{entry.sub}</span></button>)}
              </div>
              <div className={'catalog-candidate'+(caseId==='ip402'?' active':'')}>
                <div className="catalog-candidate-info">
                  <span><Globe2 size={14}/> REAL X402 CATALOG · UNPAID</span>
                  <strong>IP402 — GET /v1/geo</strong>
                  <small>0.01 USDC listed · Base · service ID {IP402_CATALOG_SERVICE_ID}. A live 402 challenge was observed, but this is not a payment or a locked quote.</small>
                </div>
                <button className="btn-outline" onClick={()=>selectCase('ip402')}>Load candidate <ArrowRight size={15}/></button>
              </div>
              {caseId==='ip402' && <div className="demo-mode-hint" role="note"><Info size={16}/><span>This real service candidate uses public example IP 8.8.8.8. Run <code>npm run inspect:ip402</code> locally to recheck the current HTTP 402 quote. The catalog, exact URL, fees and Base network still require manual review. No payment or SERV inference is initiated by choosing this example.</span></div>}
              <div className="form-divider"/><div className="field-group-label">01 / Purchase details</div>
              <label className="field"><span>Task objective <b>*</b></span><textarea rows={3} value={proposal.task} maxLength={700} onChange={e=>update('task',e.target.value)} placeholder="What is the agent trying to accomplish?"/></label>
              <div className="field-row"><label className="field"><span>Provider name</span><input value={proposal.provider} maxLength={120} onChange={e=>update('provider',e.target.value)} placeholder="Provider"/></label><label className="field"><span>Request method</span><select value={proposal.method} onChange={e=>update('method',e.target.value as Proposal['method'])}><option>GET</option></select></label></div>
              <label className="field"><span>Paid API endpoint</span><input type="url" value={proposal.endpoint} maxLength={1000} onChange={e=>update('endpoint',e.target.value)} placeholder="https://..."/></label>
              <label className="field"><span>Supporting evidence URL</span><input type="url" value={proposal.evidenceUrl} maxLength={1000} onChange={e=>update('evidenceUrl',e.target.value)} placeholder="Link to pricing or merchant documentation"/></label>
              <div className="field-group-label">02 / Spending limits</div>
              <div className="amount-fields">
                {([['amountUsd','Proposed cost'],['budgetUsd','Task budget'],['perTxUsd','Per-tx limit'],['remainingUsd','Remaining budget']] as const).map(([id,name])=><label className="field" key={id}><span>{name}</span><div className="amount-input"><span>$</span><input type="number" min="0" max="100000" step="0.01" value={proposal[id]} onChange={e=>update(id,Number(e.target.value))}/><small>USD</small></div></label>)}
              </div>
              <label className="check-field"><input type="checkbox" checked={proposal.supportsX402} onChange={e=>update('supportsX402',e.target.checked)}/><span><strong>Provider claims x402 compatibility</strong><small>Check this only if you have a provider claim; it is not independent verification.</small></span></label>
              <details className="technical-note"><summary>COUNTERTRACE &amp; live analysis settings <ChevronRight size={15}/></summary><div className="demo-mode-hint"><ShieldCheck size={17}/><span><strong>COUNTERTRACE · Graph Sharding</strong><br/>{countertraceMode==='configured-unverified'?'A live graph audit must return ALLOW before the separate signed SERV risk review. Up to two billable calls; no payment execution.':countertraceMode==='configuration-required'?'Graph enabled but server configuration is incomplete. No signed review can be issued.':'Graph integration is off in this environment. Free local policy checks remain available.'}</span></div></details>
              {servMode==='live-enabled-unverified'&&<div className="access-field"><ShieldCheck size={15}/><input type="password" value={ownerApproval} onChange={e=>setOwnerApproval(e.target.value)} autoComplete="off" placeholder="Signed owner approval token (npm run approve:owner)" aria-label="Signed owner approval token"/><span>HMAC APPROVAL</span></div>}
              <div className="demo-mode-hint"><Info size={16}/><span>Local demo ledger (this tab only, unverified): ${(localLedgerTotal/100).toFixed(2)} committed against the task budget. Run the free check repeatedly to watch split payments hard-BLOCK once the cumulative budget is exhausted. <button type="button" onClick={()=>{localLedger.current=new BudgetLedger(new MemoryLedgerStore());setLocalLedgerTotal(0);setReport(null);}}>Reset local ledger</button></span></div>
              <div className="form-actions">
                <button className={servMode==='live-enabled-unverified'?'btn-outline':'btn-dark'} onClick={localCheck}><Play size={16}/> Run free policy check</button>
                <button className={servMode==='live-enabled-unverified'?'btn-dark':'btn-outline serv-disabled'} onClick={liveAnalysis} disabled={busy || servMode!=='live-enabled-unverified'} title={servMode!=='live-enabled-unverified'?'Live SERV is intentionally disabled in the public demo. The free policy check remains available.':countertraceMode==='configured-unverified'?'Runs a graph audit, then a risk review only if ALLOW (up to two paid calls)':'Runs one potentially paid SERV inference call'}>{busy?<LoaderCircle size={16} className="spinning"/>:servMode==='live-enabled-unverified'?<Sparkles size={16}/>:<LockKeyhole size={16}/>} {busy?'Analyzing…':servMode==='live-enabled-unverified'?(countertraceMode==='configured-unverified'?'Run COUNTERTRACE + SERV':'Analyze with SERV'):'SERV disabled on public demo'}</button>
              </div>
              {servMode==='live-enabled-unverified'
                ? <div className="access-field"><LockKeyhole size={15}/><input type="password" value={access} onChange={e=>setAccess(e.target.value)} autoComplete="off" placeholder="Project access code for live SERV" aria-label="SERV access code"/><span>SERVER AUTH</span></div>
                : <div className="demo-mode-hint"><Info size={16}/><span>Local demo only. Live SERV Reasoning is disabled on this server; no AI credits or payments will be used. The live integration is separately documented in the repository.</span></div>}
              {error && <div className="alert-error" role="alert"><XCircle size={17}/>{error}</div>}
            </section>

            <section className="panel decision-panel">
              <div className="panel-header"><div className="panel-title"><span className="panel-icon"><ShieldCheck size={19}/></span><div><h3>Decision overview</h3><p>{report?'Latest evaluation':'Live local preview · not an audit yet'}</p></div></div><span className="panel-label">{report?.countertrace?'GRAPH AUDIT':report?'RECORDED':'PREVIEW'}</span></div>
              <div className={'verdict '+(isBlocked?'blocked':report?.attestation?'recorded':'review')} role="status">
                <div><div className="verdict-label"><span className={'verdict-dot '+(isBlocked?'red':'amber')}/>{isBlocked?'BLOCKED':graphDecision==='REVIEW'?'REVIEW REQUIRED':report?.attestation?'SIGNED REVIEW':report?'REVIEW REQUIRED':'AWAITING REVIEW'}</div><strong>{reviewTitle}</strong><p>{reviewDetail}</p></div>
                {isBlocked?<ShieldAlert size={34}/>:<ShieldCheck size={34}/>}
              </div>
              <div className="decision-bottom overview-costs"><div className="decision-cost"><span>Proposed charge</span><strong>{usd(proposal.amountUsd)}</strong></div><div className="decision-cost"><span>Task ceiling</span><strong>{usd(proposal.budgetUsd)}</strong></div><div className="decision-cost"><span>Transferred by app</span><strong>$0.00</strong></div></div>
              <div className="checks-heading"><strong>Policy checks</strong><span>{passed} of {displayedPolicy.checks.length} passed</span></div>
              <div className="checks-progress"><span style={{width:(passed/displayedPolicy.checks.length*100)+'%'}}/></div>
              <details className="control-details" open={isBlocked||undefined}><summary>Inspect all controls <ChevronRight size={15}/></summary><div className="checks-list">{displayedPolicy.checks.map(c=><div className="check-row" key={c.id}><span className={'check-status '+(c.passed?'ok':'fail')}>{c.passed?<Check size={15}/>:<XCircle size={15}/>}</span><div><strong>{c.title}</strong><p>{c.detail}</p></div></div>)}</div></details>
              <div className="engine-stages"><div className="field-group-label">REVIEW PIPELINE</div><div><span className="engine-dot"><Shield size={15}/></span><div><strong>Local policy</strong><small>Deterministic spending controls</small></div><span className="stage-status">{isBlocked?'Check results':'Ready'}</span></div><div><span className="engine-dot"><Activity size={15}/></span><div><strong>COUNTERTRACE</strong><small>OpenServ Graph Sharding</small></div><span className="stage-status">{graphDecision??(countertraceMode==='configured-unverified'?'Configured':'Not run')}</span></div><div><span className="engine-dot"><Fingerprint size={15}/></span><div><strong>Kite Passport</strong><small>External passkey approval</small></div><span className="stage-status">{canHandoff?'Handoff ready':'Locked'}</span></div></div>
              {report && <div className="analysis-result">
                <div className="analysis-result-head"><strong><Activity size={17}/> {report.mode==='serv-live'?'Live SERV analysis':'Local policy result'}</strong><button onClick={()=>navigate('audit')}>Audit details <ArrowRight size={15}/></button></div>
                {report.countertrace&&<div><strong>COUNTERTRACE: {report.countertrace.audit.decision}</strong><p>{report.countertrace.audit.unique_evidence_count} distinct submitted IDs · {report.countertrace.audit.remaining_budget} cents remaining · execution_authorized: false</p><p>{[...report.countertrace.audit.hard_block_flags,...report.countertrace.audit.review_flags].join(' · ')||'No policy flags returned. Not independent verification.'}</p></div>}
                {report.serv?<><p>{report.serv.summary}</p><span className={'risk-pill risk-'+report.serv.risk}>{report.serv.risk.toUpperCase()} RISK</span>{report.serv.concerns.length>0&&<ul>{report.serv.concerns.map((x,i)=><li key={i}>{x}</li>)}</ul>}</>:<p>{report.countertrace?'Graph audit completed; no signed risk review or payment was issued.':report.policy.verdict==='BLOCK'?'Request blocked by deterministic guardrails. No SERV call or payment was performed.':'Policy check completed locally. No provider verification, SERV call or payment was performed.'}</p>}
              </div>}
            </section>
          </div>
          <div className="next-step">
            <div className="next-icon"><FileCheck2 size={21}/></div><div><strong>{report?'Inspect your decision record':'Start with a free review'}</strong><p>{report?'Verify the signed record when available. No review is payment approval.':'Run the local policy check to generate an exportable audit.'}</p></div><button onClick={()=>report?navigate('audit'):localCheck()}>{report?'Open audit':'Run policy check'} <ArrowRight size={17}/></button>
          </div>
        </>}

        {area==='audit' && <>
          <div className="section-head"><div><div className="section-kicker">REPRODUCIBLE EVIDENCE</div><h2>Verify & audit</h2><p>Verify the signed decision, inspect the evidence and export a record. A signature is not proof of payment.</p></div><span className="section-step">02 / 03 · Verify</span></div>
          <section className="panel audit-panel">
            <div className="panel-header"><div className="panel-title"><span className="panel-icon"><FileCheck2 size={19}/></span><div><h3>Latest evaluation</h3><p>Saved only in this browser tab until export.</p></div></div><span className="panel-label">LOCAL SESSION</span></div>
            {!report?<div className="empty-state"><div className="empty-icon"><Activity size={25}/></div><h3>No audit recorded yet</h3><p>Run a local policy check or a live SERV analysis in the workspace to create an audit.</p><button className="btn-dark" onClick={()=>navigate('workspace')}>Go to workspace <ArrowRight size={16}/></button></div>:
            <><div className="audit-summary"><div><span>FINAL POLICY STATUS</span><strong className={report.policy.verdict==='BLOCK'?'text-red':'text-amber'}>{report.policy.verdict}</strong></div><div><span>EXECUTION</span><strong>NOT EXECUTED</strong></div><div><span>ANALYSIS TYPE</span><strong>{report.countertrace?'GRAPH AUDIT':report.mode==='serv-live'?'LIVE SERV':'LOCAL POLICY'}</strong></div><div><span>EVALUATED</span><strong>{new Date(report.createdAt).toLocaleString()}</strong></div></div>
            <div className="audit-section-title">Control-by-control evidence</div>
            <div className="audit-records">{report.policy.checks.map((c,i)=><div key={c.id}><span className="record-number">{String(i+1).padStart(2,'0')}</span><Dot ok={c.passed}/><div><strong>{c.title}</strong><p>{c.detail}</p></div><span className={c.passed?'record-passed':'record-blocked'}>{c.passed?'PASS':'FAIL'}</span></div>)}</div>
            {report.countertrace&&<div className="serv-audit"><div className="audit-section-title">COUNTERTRACE · {report.countertrace.audit.decision}</div><p>Graph model: {report.countertrace.model} · Response: {report.countertrace.responseId}</p><p>Execution authorized: false · Evidence is submitted, not verified. The graph digest is included in a signed policy only if the separate risk review is issued.</p><details className="technical-note"><summary>Raw graph audit JSON <ChevronRight size={15}/></summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:12}}>{JSON.stringify(report.countertrace.audit,null,2)}</pre></details></div>}
            {report.serv && <div className="serv-audit"><div className="audit-section-title">SERV Reasoning assessment · {report.model||'configured model'}</div><p>{report.serv.summary}</p><strong>Evidence gaps</strong><ul>{report.serv.evidenceGaps.length?report.serv.evidenceGaps.map((x,i)=><li key={i}>{x}</li>):<li>Provider verification still requires an external source.</li>}</ul></div>}
            {report.attestation && <div className="signed-proof"><div><strong><ShieldCheck size={16}/> Server-signed decision</strong><p>{verification==='verified'?'Purchase, policy and SERV assessment verified · no payment verified':verification==='invalid'?'Verification failed · this decision is not authenticated':'HMAC-SHA256 binds the purchase intent, policy checks and SERV assessment. This is not a payment receipt.'}</p></div><button className="btn-outline" disabled={verification==='checking'} onClick={verifyAttestation}>{verification==='checking'?'Checking…':verification==='verified'?'Verify again':verification==='invalid'?'Retry verification':'Verify signature'}</button></div>}
            <div className="audit-export"><span><Info size={17}/> Reports are not signed on-chain or merchant-verified.</span><button className="btn-dark" onClick={exportAudit}><Download size={16}/> Export JSON audit</button></div></>}
          </section>
          <div className="next-step"><div className="next-icon"><Fingerprint size={21}/></div><div><strong>{servApproved?'Signed review verified':'Kite handoff remains gated'}</strong><p>{servApproved?'Continue with independent catalog checks and passkey authorization.':'You may inspect the external process, but payment commands remain locked until all gates pass.'}</p></div><button onClick={()=>navigate('passport')}>Inspect Kite handoff <ArrowRight size={17}/></button></div>
        </>}

        {area==='passport' && <>
          <div className="section-head"><div><div className="section-kicker">HUMAN-IN-THE-LOOP</div><h2>Kite Passport handoff</h2><p>Inspect the real provider, obtain SERV assessment and explicitly approve a bounded Kite spending session.</p></div><span className="section-step">03 / 03 · Authorize</span></div>
          <div className="handoff-banner"><div className="handoff-badge"><Fingerprint size={24}/></div><div><h3>No payment is initiated by this browser.</h3><p>Kite currently exposes the approved flow through its CLI and agent skills. No public HTTP API is documented, so SpendProof generates commands instead of pretending to complete an x402 purchase. <a href="https://docs.gokite.ai/api-reference" target="_blank" rel="noreferrer">View the official API status <ExternalLink size={13}/></a></p></div></div>
          <section className="panel handoff-panel">
            <div className="panel-header"><div className="panel-title"><span className="panel-icon"><Code2 size={19}/></span><div><h3>Verified workflow, not automatic payment</h3><p>Copy the commands into your authenticated Kite-enabled terminal.</p></div></div><span className="panel-label">EXTERNAL CLI</span></div>
            <div className="catalog-review">
              <div className="catalog-review-title"><div><h3>Catalog cross-check</h3><p>Run discovery and inspection in your Kite terminal, then enter the exact information you observed. This form does not fetch or authenticate catalog records.</p></div><span>{catalogChecks.filter(c=>c.passed).length}/{catalogChecks.length} checks</span></div>
              <div className="field-row">
                <label className="field"><span>Kite catalog service ID</span><input value={catalogReview.serviceId} maxLength={120} onChange={e=>changeCatalog('serviceId',e.target.value)} placeholder="Copy from ksearch output" autoComplete="off"/></label>
                <label className="field"><span>Listed price (USDC)</span><input type="number" min="0" step="0.01" value={catalogReview.priceUsd} onChange={e=>changeCatalog('priceUsd',Number(e.target.value))}/></label>
              </div>
              <label className="field"><span>Catalog endpoint (must match exactly)</span><input type="url" value={catalogReview.endpoint} maxLength={1000} onChange={e=>changeCatalog('endpoint',e.target.value)} placeholder="Paste endpoint from the inspected service"/></label>
              <label className="check-field"><input type="checkbox" checked={catalogReview.userConfirmed} onChange={e=>changeCatalog('userConfirmed',e.target.checked)}/><span><strong>I independently compared the price and URL with the live Kite catalog.</strong><small>This is a manual acknowledgement, not a verified API response. Never paste private keys or Passport sessions.</small></span></label>
              <div className="catalog-checks">{catalogChecks.map(c=><div key={c.id} className={c.passed?'review-pass':'review-fail'}>{c.passed?<Check size={14}/>:<XCircle size={14}/>} {c.label}</div>)}</div>
            </div>
            <div className="allowance-guard">
              <div className="allowance-head"><ShieldAlert size={21}/><div><strong>Important: allowance fallback can bypass an expired session</strong><p>Kite may pay using a previously approved recurring allowance when your session is missing or expired. For strict one-purchase control, review and disable any fallback allowance in Passport before executing.</p></div></div>
              <label className="check-field"><input type="checkbox" checked={kiteSafety.allowanceReviewed} onChange={e=>setKiteSafety({allowanceReviewed:e.target.checked,activeSessionConfirmed:false})}/><span><strong>I checked my Kite allowance and accepted or disabled fallback spending.</strong><small>This confirmation is manual. SpendProof cannot inspect your Passport settings.</small></span></label>
              <label className="check-field"><input type="checkbox" disabled={!canCreateSession} checked={kiteSafety.activeSessionConfirmed} onChange={e=>setKiteSafety(v=>({...v,activeSessionConfirmed:e.target.checked}))}/><span><strong>I approved the exact session with my passkey, selected it in the CLI, and just confirmed it is active.</strong><small>Do this only after running the generated session commands. Check again immediately before payment; a session may expire at any time.</small></span></label>
            </div>
            {!canHandoff && <div className="blocked-alert"><ShieldAlert size={17}/> Payment execution stays locked until a signed SERV review, matching catalog, reviewed allowance, and a manually confirmed active passkey-approved session. Discovery and inspection remain available.</div>}
            <div className="handoff-integrity" role="status"><div><ShieldCheck size={18}/><div><strong>{handoffState==='READY'?'Fresh signed SERV review verified':handoffState==='SIGNATURE_UNVERIFIED'?'Verify your SERV decision before a payment handoff':handoffState==='REVIEW_EXPIRED'?'SERV review expired — run a new analysis':handoffState==='REQUEST_CHANGED'?'Purchase changed — run a new SERV analysis':handoffState==='DENIED'?'SERV assessment declined this payment':'Live SERV assessment required'}</strong><p>{handoffState==='READY'?'The server authenticated the signed intent, full policy and SERV explanation. This does not authenticate the merchant or execute a payment.':handoffState==='REVIEW_EXPIRED'?'Reviews can authorize a new handoff for 10 minutes only. Historical signatures remain viewable in Audit Trail.':'Open Audit Trail and verify the complete signed record, then return here. A local check is not a SERV approval.'}</p></div></div>{report?.attestation && handoffState!=='READY' && <button className="btn-outline" onClick={()=>navigate('audit')}>Open audit verification</button>}</div>
            <div className="command-list">{commands.map((c,i)=><div className="command-block" key={c.id}><div className="command-title"><span className="command-index">{i+1}</span><div><strong>{c.title}</strong><p>{c.description}</p></div><span className="command-state">{c.stage}</span></div><div className={'terminal '+(c.command===null?'disabled':'')}><code>{c.command??'Locked until the relevant review and authorization requirements are satisfied.'}</code><button disabled={c.command===null} title={'Copy '+c.title} onClick={()=>copy(c.command??'',c.id)}>{copied===c.id?<Check size={17}/>:<Copy size={17}/>}</button></div></div>)}</div>
            <details className="receipt-disclosure"><summary>Optional · Reconcile external payment evidence <ChevronRight size={15}/></summary><section className="receipt-review" aria-labelledby="receipt-review-title">
              <div className="receipt-review-header">
                <div><div className="section-kicker">OPTIONAL EVIDENCE</div><h3 id="receipt-review-title">Reconcile Kite activity</h3><p>After executing a real transaction outside SpendProof, compare the reported session, service, price and activity ID. No live Kite API is called here.</p></div>
                <span className="receipt-origin">USER-ENTERED · NOT VERIFIED</span>
              </div>
              <div className="field-row">
                <label className="field"><span>Reported payment status</span><select value={observation.status} onChange={e=>setObservation(o=>({...o,status:e.target.value as PaymentObservation['status']}))}><option value="pending">Pending / unknown</option><option value="failed">Failed</option><option value="success">Success reported</option></select></label>
                <label className="field"><span>Reported amount (USDC)</span><input type="number" min="0" step="0.01" value={observation.amountUsd} onChange={e=>setObservation(o=>({...o,amountUsd:Number(e.target.value)}))}/></label>
              </div>
              <div className="field-row">
                <label className="field"><span>Kite session ID</span><input value={observation.sessionId} maxLength={160} autoComplete="off" onChange={e=>setObservation(o=>({...o,sessionId:e.target.value}))} placeholder="Public identifier only; no credentials"/></label>
                <label className="field"><span>Catalog service ID</span><input value={observation.serviceId} maxLength={160} autoComplete="off" onChange={e=>setObservation(o=>({...o,serviceId:e.target.value}))} placeholder="Service ID shown in activity"/></label>
              </div>
              <label className="field"><span>Endpoint reported by Kite</span><input type="url" value={observation.endpoint} maxLength={1000} onChange={e=>setObservation(o=>({...o,endpoint:e.target.value}))} placeholder="Exact paid endpoint"/></label>
              <label className="field"><span>Kite activity / transaction reference</span><input value={observation.activityReference} maxLength={200} autoComplete="off" onChange={e=>setObservation(o=>({...o,activityReference:e.target.value}))} placeholder="Activity ID or on-chain reference, not an authentication token"/></label>
              <label className="check-field"><input type="checkbox" checked={observation.checkedInPassport} onChange={e=>setObservation(o=>({...o,checkedInPassport:e.target.checked}))}/><span><strong>I personally reviewed this transaction in Kite Passport activity.</strong><small>No passkey, session secret, private key or access token should ever be entered here.</small></span></label>
              <div className={'receipt-result '+(reconciliation.outcome==='MATCHED_UNVERIFIED'?'receipt-match':reconciliation.outcome==='MISMATCH'?'receipt-mismatch':'receipt-empty')}>
                <strong>{reconciliation.outcome==='MATCHED_UNVERIFIED'?'Reported fields match · NOT independently verified':reconciliation.outcome==='MISMATCH'?'Mismatch or incomplete evidence':'No payment evidence recorded'}</strong>
                <p>{reconciliation.outcome==='MATCHED_UNVERIFIED'?'The manually entered details match the proposed purchase. Only Passport and an independent settlement check can confirm the payment.':reconciliation.outcome==='MISMATCH'?'Compare the service, URL, amount, status and activity reference with the actual Kite output. Do not claim success.':'Complete this optional section only after an actual Kite request. SpendProof never pretends a transaction happened.'}</p>
                {reconciliation.checks.length>0 && <div className="receipt-checks">{reconciliation.checks.map(c=><span key={c.id} className={c.passed?'receipt-pass':'receipt-fail'}>{c.passed?<Check size={13}/>:<XCircle size={13}/>} {c.title}</span>)}</div>}
              </div>
            </section></details>
            {notifications && <div className="alert-error" role="alert">{notifications}</div>}
            <div className="handoff-footer"><span><ShieldCheck size={18}/> Manual guidance only. Kite Passport enforces the actual session and allowance; SpendProof never executes payments.</span><a href="https://agentpassport.ai/dashboard" target="_blank" rel="noreferrer">Open Passport dashboard <ArrowUpRight size={16}/></a></div>
          </section>
        </>}

        <details className="product-evidence"><summary><span><ReceiptText size={17}/> Prior real-world acceptance &amp; technical evidence</span><ChevronRight size={16}/></summary>        <section className="live-proof" aria-label="Documented live x402 acceptance">
          <div className="live-proof-header"><div className="live-proof-icon"><CheckCircle2 size={21}/></div><div><span className="live-proof-kicker">DOCUMENTED REAL-WORLD ACCEPTANCE · NOV 04, 2026</span><h3>0.01 USDC x402 payment — external Kite CLI</h3><p>A passkey-approved, limited Kite Passport session completed an IP402 GeoIP GET on Base. This is an operator-documented prior transaction, <strong>not a payment made by this website</strong>.</p></div></div>
          <div className="live-proof-facts">
            <span><small>NETWORK</small><strong>Base Mainnet</strong></span>
            <span><small>AMOUNT</small><strong>0.01 USDC</strong></span>
            <span><small>API RESULT</small><strong>HTTP 200</strong></span>
            <span><small>WEB PAYMENT</small><strong>Not supported</strong></span>
          </div>
          <div className="live-proof-links">
            <a href="https://basescan.org/tx/0xe3e247e6cc7f3cd740ed7cc814f7d39f39e21f38e1633de6677cfe68175921cd" target="_blank" rel="noopener noreferrer">View on BaseScan <ExternalLink size={15}/></a>
            <a href="https://github.com/bearbaba/SpendProof/blob/main/docs/KITE_PAID_ACCEPTANCE.md" target="_blank" rel="noopener noreferrer">Read evidence & limits <ExternalLink size={15}/></a>
          </div>
          <p className="live-proof-caveat"><Info size={15}/> Explorer transaction details were supplied during operator acceptance; SpendProof has not independently fetched an RPC receipt. User-entered activity in the Verify flow remains unverified.</p>
        </section></details>
        <footer className="footer"><span><BrandMark small/> SpendProof <i>·</i> Built for OpenServ Hackathon 02</span><span>No automatic transfers <span className="footer-dot"/> Evidence before execution</span></footer>
      </div>
    </main>
  </div>;
}
