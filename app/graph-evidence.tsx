'use client';

import { useState } from 'react';
import runs from '../docs/evidence/2026-12-06-console-runs.json';

const scenarios = [
  { key: 'clean', label: 'Two distinct records' },
  { key: 'duplicate', label: 'Repeated record' },
  { key: 'conflict', label: 'Conflicting record' },
] as const;

export function GraphEvidence() {
  const [selected, setSelected] = useState<string>('clean');
  const run = runs.find(item => item.which === selected)!;
  const { input, audit } = run;
  return (
    <section id="graph-evidence" aria-labelledby="graph-heading" className="trace">
      <header>
        <span>OpenServ Console · Recorded December 6, 2026</span>
        <h2 id="graph-heading">Same purchase. Three decisions.</h2>
        <p>Compare a {input.requested_amount}-cent request against a {input.approved_budget}-cent budget. Each case requires {input.required_evidence_count} distinct records.</p>
      </header>
      <div role="group" aria-label="Compare recorded cases" className="choices">
        {scenarios.map(item => <button key={item.key} type="button" aria-pressed={selected === item.key} onClick={() => setSelected(item.key)}>{item.label}</button>)}
      </div>
      <div className="result" aria-live="polite">
        <strong data-decision={audit.decision}>{audit.decision}</strong>
        <div><b>{audit.decisive_factors.join(' ')}</b><p>{audit.unique_evidence_count} distinct of {input.evidence_records.length} submitted · {run.cost} run cost · Execution authorized: {String(audit.execution_authorized)}</p></div>
      </div>
      <details key={selected}><summary>Inspect submitted records and returned audit</summary>
        <pre>{JSON.stringify({input, audit}, null, 2)}</pre>
      </details>
      <footer>Evidence agent → policy script → decision router → terminal audit. <a href="https://github.com/bearbaba/SpendProof/blob/main/docs/evidence/2026-12-06-console-runs.json">View all eight recorded runs ↗</a></footer>
      <style jsx>{`
        .trace { scroll-margin-top: 1rem; margin: 1rem 0; padding:clamp(16px,3vw,28px); background:white; border:1px solid #d6e0e9; border-radius:16px; color:#14273c; min-width:0 }
        header span,footer,.result p {font-size:.82rem;color:#45596b}
        h2 {font-size:clamp(1.35rem,3vw,1.85rem);margin:.35rem 0;letter-spacing:-.035em}
        p {margin:.35rem 0;line-height:1.5}
        .choices {display:flex;flex-wrap:wrap;gap:6px;margin:1rem 0}
        button,summary {cursor:pointer}
        button {background:white;border:1px solid #a6b5c1;color:#293f52;border-radius:8px;padding:10px 14px;font:inherit;font-size:.88rem}
        button[aria-pressed=true] {background:#17324a;color:white;border-color:#17324a}
        button:focus-visible, summary:focus-visible,a:focus-visible {outline:3px solid #217bbb;outline-offset:3px}
        .result {display:flex;align-items:flex-start;flex-wrap:wrap;gap:12px;background:#f4f7fa;padding:14px;border-radius:8px}
        .result div {flex:1 1 240px}
        .result strong {padding:4px 8px;border-radius:5px;font-size:.82rem}
        [data-decision=ALLOW] {background:#d6f4e4;color:#165c39}
        [data-decision=REVIEW] {background:#ffedbc;color:#624900}
        [data-decision=BLOCK] {background:#ffe0dc;color:#872820}
        details {margin:14px 0;font-size:.87rem}
        pre {white-space:pre-wrap;overflow-wrap:anywhere;max-height:23rem;overflow:auto;background:#f4f7fa;padding:12px}
        footer {line-height:1.6} footer a {color:#12568e;text-decoration:underline}
      `}</style>
    </section>
  );
}
