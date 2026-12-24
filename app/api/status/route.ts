import { NextResponse } from 'next/server';

export const runtime='nodejs';
export const dynamic='force-dynamic';

import { graphModelValid } from '../../../lib/countertrace';
import { resolveOwnerCeilingCents } from '../../../lib/owner-policy';
import { resolveCumulativeCapCents, serverStores, sharedStoreMissing } from '../../../lib/server-ledger';

export function GET() {
  const enabled = process.env.SPENDPROOF_ENABLE_LIVE_SERV === 'true';
  const ownerCeiling=resolveOwnerCeilingCents(process.env.SPENDPROOF_MAX_SIGNED_TX_USD);
  const configured = Boolean(
    process.env.SERV_REASONING_API_KEY &&
    process.env.SERV_MODEL &&
    (process.env.SPENDPROOF_ACCESS_CODE?.length || 0) >= 16 &&
    (process.env.SPENDPROOF_AUDIT_SECRET?.length || 0) >= 32 &&
    (process.env.SPENDPROOF_OWNER_APPROVAL_SECRET?.length || 0) >= 32 &&
    !sharedStoreMissing(process.env)
  );
  const stores = serverStores();
  const cumulativeCap = ownerCeiling === null ? null
    : resolveCumulativeCapCents(process.env.SPENDPROOF_CUMULATIVE_CAP_USD, ownerCeiling);
  return NextResponse.json({
    service:'SpendProof',
    policyEngine:'ready',
    servMode:enabled && configured && ownerCeiling!==null ? 'live-enabled-unverified' : 'disabled',
    countertraceMode:process.env.SPENDPROOF_ENABLE_COUNTERTRACE==='true'
      ? enabled && configured && ownerCeiling!==null && (graphModelValid(process.env.SERV_COUNTERTRACE_MODEL) || (graphModelValid(process.env.SERV_COUNTERTRACE_MODEL_E) && graphModelValid(process.env.SERV_COUNTERTRACE_MODEL_D) && process.env.SERV_COUNTERTRACE_MODEL_E!==process.env.SERV_COUNTERTRACE_MODEL_D))
        ? 'configured-unverified' : 'configuration-required'
      : 'disabled',
    serverReviewMaxUsd:ownerCeiling===null?null:ownerCeiling/100,
    serverReviewCapConfigured:ownerCeiling!==null,
    cumulativeCapUsd:cumulativeCap===null?null:cumulativeCap/100,
    // Honest durability label: memory-ephemeral is per-instance only;
    // file is durable only on a durable filesystem (not Vercel); postgres
    // is shared by all instances. Reports configuration, not reachability.
    ledgerMode:stores.ledger.mode,
    approvalNonceMode:stores.nonces.mode,
    auditLogMode:stores.audit.mode,
    ownerApproval:'hmac-signed-single-use',
    kiteMode:'external-cli-only',
    paymentExecution:'not-available-in-app',
    independentPaymentVerification:false,
  },{headers:{'Cache-Control':'no-store'}});
}
