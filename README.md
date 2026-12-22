# SpendProof

**Decision evidence before agent payments.** Built for the OpenServ Hackathon 02 (Kite track).

SpendProof evaluates whether an AI agent's proposed API purchase is within explicit spending constraints and has enough evidence to proceed. It never represents a proposed or simulated charge as an executed payment.

## Quickstart (5 minutes, no wallet, no payment)

**Option A — public demo.** Open https://spendproof.vercel.app/, choose **Try the demo**, then **Run free policy check** several times in a row. The local demo ledger accumulates each check against the task budget in your tab, so split payments visibly hard-BLOCK (`CUMULATIVE_BUDGET_EXCEEDED`) once the cumulative budget is exhausted. This tab-local ledger is an unverified demonstration of the mechanism, not server enforcement.

**Option B — run it yourself.**

```bash
git clone https://github.com/bearbaba/SpendProof.git
cd SpendProof
npm install
npm test          # deterministic suite, no credentials needed
npm run dev       # http://localhost:3000
```

**Option C — call the protected API on your own deployment.** Credentials go in headers only; a credential in the URL query string is rejected (`CREDENTIAL_IN_QUERY`). The live path also requires a single-use HMAC-signed owner approval — a self-declared "owner authorized" flag is not accepted:

```bash
# 1. Mint a single-use approval for exactly this amount + payee host
SPENDPROOF_OWNER_APPROVAL_SECRET=<your-32+-char-secret> \
  npm run approve:owner -- --amount 0.25 --payee api.weather.example.org

# 2. Call the gate (access code + approval in headers, never in the URL)
curl -X POST https://your-deployment.example/api/analyze \
  -H 'Content-Type: application/json' \
  -H 'x-spendproof-access: <your-access-code>' \
  -H 'x-spendproof-owner-approval: <token-from-step-1>' \
  -d '{"proposal":{"task":"Retrieve one weather dataset for Tokyo","provider":"Weather API","endpoint":"https://api.weather.example.org/current","evidenceUrl":"https://weather.example.org/pricing","amountUsd":0.25,"budgetUsd":5,"perTxUsd":1,"remainingUsd":5,"supportsX402":true,"method":"GET"},"idempotencyKey":"my-first-request-1"}'
```

Found something broken or confusing? Please open an issue — critical feedback is exactly what this project needs. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Try the Expansion Round demo

[Compare three recorded decisions on the live site](https://spendproof.vercel.app/#graph-evidence). The purchase stays at 250 cents and the budget at 500 cents. Switch between distinct, repeated and conflicting records to inspect what changes. Each case includes its exact input, returned audit and displayed cost. The comparison reads saved OpenServ Console results and costs visitors zero credits. [Watch the 21-second evidence walkthrough](https://spendproof.vercel.app/three-decisions.mp4), the [95-second two-graph walkthrough on YouTube](https://youtu.be/tEPXgOb_sVg), or the original [85-second (1:25) demo](https://youtu.be/cgwZJ7Dmh8k).

Open [SpendProof](https://spendproof.vercel.app/) on a phone or desktop. A reviewer can complete this walkthrough without a wallet or API key.

1. **Review.** Choose **Try the demo** and **Run free policy check**. Inspect the recorded decision for the sample purchase. Select **Over spending cap** and run the check again to see which limit failed.
2. **Verify.** Open **Audit & verify** and select **Export JSON audit**. The public report identifies its mode as `local-policy` and records `paymentExecuted: false`. A protected live review additionally carries a server signature for verification.
3. **Authorize.** Open **Kite handoff**. Inspect the prerequisites and locked command. A local review leaves the external payment command disabled.

On December 6, 2026 the public site passed a Chromium walkthrough at 1440 × 900 and at an emulated mobile viewport of 390 × 844. On both, the free review opened an audit marked `NOT EXECUTED`. Inspecting the Kite handoff showed the session confirmation disabled and payment execution locked.

COUNTERTRACE is SpendProof’s OpenServ Graph Sharding gate inside the protected review path: COUNTERTRACE-E analyzes the evidence and COUNTERTRACE-D decides and audits. Its evidence agent examines submitted records, code checks the spending policy, and a decision routes the case to an ALLOW, REVIEW or BLOCK audit. The public walkthrough exercises the local path. [Saved graph and API acceptance status](docs/COUNTERTRACE.md) · [Graph recovery record](docs/COUNTERTRACE_RECOVERY.md)

## Real Kite x402 payment acceptance — November 4, 2026

**Operator-observed real payment PASS:** after a fresh SERV-signed review (medium / REVIEW, verified HMAC and tamper rejection) and a passkey-approved dedicated Passport session limited to 0.01 USD per transaction and total, the builder executed **one external Kite CLI x402 GET** for IP402 on Base. Kite reported HTTP **200**, a successful x402 payment response, a real GeoIP JSON result, 0.01 USDC spent, and a `completed` payment event. Kite-reported Base USDC balance changed from 0.978938 to 0.968938. The transaction hash is [`0xe3e247e6cc7f3cd740ed7cc814f7d39f39e21f38e1633de6677cfe68175921cd`](https://basescan.org/tx/0xe3e247e6cc7f3cd740ed7cc814f7d39f39e21f38e1633de6677cfe68175921cd).

**Evidence boundary:** the operator also provided a BaseScan transaction record reporting **Success** in block **53494088** and the matching **0.01 official Base USDC Transfer** to `0xEd617F79201248Df99909fBde4269b6EEAEE39B6`. This is user-supplied public-explorer evidence, not a directly fetched independent JSON-RPC receipt. SpendProof never executed the payment in its own browser/server; the CLI handoff is still external. See [Kite paid acceptance evidence](docs/KITE_PAID_ACCEPTANCE.md). Keep live SERV disabled in public production.

## Expansion Round — COUNTERTRACE integration

SpendProof now includes an opt-in server-side COUNTERTRACE Graph Sharding gate in the existing live purchase review. The saved graph is called through the SERV Responses API; independent local checks reject inconsistent decisions, counters, flags, evidence references and any execution authorization. Only a validated ALLOW can advance to the existing separately signed SERV risk review. Neither authorizes payment. The public demo remains free and paid graph execution is off by default. See [integration and acceptance checklist](docs/COUNTERTRACE.md). Three authenticated calls from the SpendProof adapter on December 6, 2026 covered all three outcomes: two distinct records returned ALLOW, a duplicate record returned REVIEW, and missing owner authorization returned BLOCK. [Response IDs, timings and GitHub Actions logs](docs/COUNTERTRACE.md#authenticated-branch-coverage--december-6-2026). For the Expansion Round the gate runs as two saved graphs — COUNTERTRACE-E (evidence: Script counts distinct IDs, Agent reads records, Script validates findings) and COUNTERTRACE-D (decision/audit: Script recomputes policy, a decision node routes, Script terminals emit the audit) — with the adapter re-validating E’s report before D runs and D’s audit after, failing closed on any mismatch. All eight protected acceptance cases pass on the live graphs (clean twice, exact budget boundary, duplicate, conflict, owner-false, injection, over-budget), and three adversarial cases — an amount-edited receipt, a stale receipt reused for a new request, and split payments evading the budget — all route to REVIEW at the graph layer. Since December 22, 2026 the server additionally hard-BLOCKs split payments before the graph is called, via the cumulative budget ledger below. Every audit records `paymentExecuted=false`. See [two-graph design and acceptance evidence](docs/COUNTERTRACE_TWO_GRAPH.md).

## Current scope

- Deterministic policy checks (budget, per-transaction ceiling, merchant URL, evidence requirements).
- Cumulative budget ledger: reserved+committed amounts accumulate per owner + budget scope + window, so split payments hard-BLOCK (`CUMULATIVE_BUDGET_EXCEEDED`) past the server-owned cumulative cap. Idempotency keys make replays safe (no double-count). See the durability limits below.
- Signed owner approval: the live path requires a single-use HMAC token binding amount, currency, payee, expiry and nonce (`npm run approve:owner`). Self-declared approval is rejected; tampered, expired, mismatched or replayed tokens fail closed.
- Header-only credentials: access code and approval travel in headers; any credential parameter in the URL query string is rejected.
- Optional **real SERV Reasoning** call via server-only `SERV_REASONING_API_KEY` and `SERV_MODEL`.
- User-controlled, clearly labeled test scenarios and JSON audit export.
- Server-HMAC-signed V2 decision receipt binds the complete proposal, policy decision and SERV explanation. **The user must verify the signature, and that review must be under 10 minutes old, before a Kite handoff unlocks.** This is not a payment receipt.
- Post-payment local reconciliation of user-entered session/service/price/activity evidence. Matching data remains **unverified**, not a cryptographic payment proof.
- Kite Passport CLI handoff (discover, inspect the exact service, compare price/endpoint, review allowance fallback, passkey-approve and select a one-payment session, check active session, execute and inspect activity) — no server-side custody.
- No payment is executed by this web UI. The external Kite CLI remains the only execution channel. Client-entered budgets are advisory until a human approves a scope-limited Kite session.

## Setup

```bash
npm install
cp .env.example .env.local
npm run dev
```

Configure `SERV_REASONING_API_KEY`, an available `SERV_MODEL`, a private **16+ character** `SPENDPROOF_ACCESS_CODE`, a random 32+ character `SPENDPROOF_AUDIT_SECRET`, a separate random 32+ character `SPENDPROOF_OWNER_APPROVAL_SECRET`, and explicitly set `SPENDPROOF_ENABLE_LIVE_SERV=true` to enable live analysis. The default is `false` to prevent unexpected credit use. Without those variables, deterministic tests still work; the live endpoint refuses rather than faking AI output.

```bash
npm run test
npm run typecheck
npm run build
npm run smoke:production
```

The production smoke test starts the compiled Next.js application using **fake test-only server values**. It exercises public Home, capability status, disabled paid inference, complete V2 verification and tampering. It does not call SERV or Kite and is mandatory in CI.

To verify SERV Reasoning with **your own server-side credentials** (a real credit-bearing request), set the keys in `.env.local`, then run:

```bash
npm run smoke:serv
```

This command prints model, risk and token counts but never prints credentials. On November 4, 2026, the builder confirmed a live `SERV_LIVE_RESPONSE_VALID` result using `gemini-3.1-flash-lite` (590 prompt tokens, 132 completion tokens, medium risk / REVIEW); this proves **live inference**, not a payment. A separate signed local SERV acceptance also passed on November 4, 2026 (details below). Do not commit `.env.local`.

### Signed live SERV acceptance (separate, optional paid call)

First run the free, offline configuration and policy check:

```bash
npm run accept:serv
```

If it prints `SERV_SIGNED_PREFLIGHT_PASS`, and **only if you approve one more potentially billable OpenServ inference**, run:

```bash
npm run accept:serv -- --live
```

The second command uses the app's production signing function on the **actual unpaid IP402 GET intent**, signs a V2 decision, verifies its HMAC and exact bundle, rejects a deliberately tampered intent, and writes a redacted local acceptance file under `out/` (git-ignored). It makes **exactly one** OpenServ request, with no automatic retry. The saved file contains the signed decision, not the API key, access code, HMAC secret, wallet secret or payment. A `REVIEW` result is not merchant verification or permission to pay; the 10-minute handoff freshness limit and all external Kite checks still apply. On November 4, 2026, the builder completed this local paid acceptance with `SERV_SIGNED_LIVE_ACCEPTANCE_PASS`: 916 prompt / 140 completion tokens, `signatureValid=true`, `bundleIntact=true`, `tamperRejected=true`, `reviewGate=READY`, `paymentExecuted=false`. This is operator-reported CLI evidence, **not** an independently checked web / Kite payment. The browser HTTP roundtrip separately passed on localhost according to operator screenshots; see [Local web acceptance](docs/LOCAL_WEB_ACCEPTANCE.md). The Next.js `/api/analyze` and `/api/verify` routes currently have separate mock-backed CI HTTP tests.

To inspect **your installed Kite CLI syntax** without logging in or making any payment, run `npm run preflight:kite`. This checks only CLI `--version` and `--help`; it reports candidate command dialects, not a verified live transaction. The local Kite CLI is not required in GitHub Actions.

For the **no-wallet demo**, follow [Hackathon 02 release walkthrough and evidence checklist](docs/HACKATHON02_RELEASE.md). The public demo uses only local checks when SERV is disabled; there are no fake payment results.

Read [Kite integration and pending acceptance](docs/KITE_INTEGRATION.md) before generating a spending session.

## Server-owned decision ceiling

The browser's budget, remaining amount, and per-transaction limit are **untrusted inputs**, not an authoritative payment policy. To prevent an AI agent from raising those numbers and obtaining a larger signed recommendation, the server adds its own `owner_ceiling` decision check. By default `SPENDPROOF_MAX_SIGNED_TX_USD` is **1.00 USDC per reviewed purchase** (adjustable by the server owner up to 100.00). Invalid configuration fails closed; requests above the ceiling are blocked **before** contacting SERV. The signed audit bundle includes the server-controlled check.

This protects **what SpendProof signs**. It does **not** control or guarantee the actual external Kite payment. Only a passkey-approved session and Kite's own enforcement can do that. Never describe a manually entered browser budget as an on-chain cap.

## Cumulative budget ledger and signed owner approval

Per-request checks cannot see split payments: three requests of 250c each pass a 500c budget one at a time. The live gate therefore reserves every approved-for-review amount in a ledger keyed by owner + budget scope + window (`lib/ledger.ts`). Reservations count immediately, commit when the signed review completes, and release if a downstream gate blocks. Past the server-owned cumulative cap (`SPENDPROOF_CUMULATIVE_CAP_USD`, defaulting to the per-purchase ceiling) the gate returns a hard **BLOCK** with reason code `CUMULATIVE_BUDGET_EXCEEDED` before any paid inference. Replaying the same `idempotencyKey` never double-counts; reusing a key for a different amount is an `IDEMPOTENCY_CONFLICT` block.

**Durability, honestly:** the default store is in-memory and ephemeral per process instance. `SPENDPROOF_LEDGER_PATH` switches to a JSON file store, which is durable only on a durable filesystem (self-hosted process or mounted volume) — **not** on Vercel/serverless, where the filesystem is ephemeral and per-instance. `/api/status` reports the active `ledgerMode` (`memory-ephemeral` or `file`) so nobody has to guess. A hard cross-instance cap requires plugging an external KV/DB store with atomic compare-and-append into the small `LedgerStore` interface; that adapter does not exist yet.

Owner approval on the live path is a single-use HMAC-SHA256 token (`lib/owner-approval.ts`) binding amount, currency, payee host, expiry and nonce, minted by the owner with `npm run approve:owner`. The server verifies signature, expiry, amount/payee match and nonce freshness, and rejects self-declared approval. Nonce replay protection uses the same durability caveats as the ledger. The free local demo path remains available and is labelled local/unverified; it never claims server enforcement.

## SERV credit protection

- The browser can always run local policy checks, even if SERV is disabled.
- Live paid inference defaults to **OFF**; set `SPENDPROOF_ENABLE_LIVE_SERV=true` on the server only after you configure an account spending limit.
- The server rejects malformed/oversized JSON requests, enforces a **15-second cooldown**, allows only **one concurrent call**, and caps usage to **20 calls per 24h per running process**.
- **Critical:** these are **process-local**, not durable rate limits across serverless instances, deployments, or restarts. Use an OpenServ provider-side spending/credit cap and preferably a durable shared rate limiter before public exposure.
- `/api/status` reports policy mode and whether SERV was configured, without revealing secrets. It cannot prove that a live inference succeeded.
- Never paste an API key or passkey into the project browser; the project access code is a separate credential, not the SERV API key.

## Developer acceptance: mocked SERV upstream

The normal `npm test` suite covers success and fail-closed SERV calls using a **mock upstream** (no credits, no real access). Tests cover malformed JSON, truncated results, upstream errors, DENY, network loss, signature binding and reuse of expired decisions. The real `npm run smoke:serv` remains a separate opt-in credit-bearing test.

## Safety

All spending limits are enforced by deterministic code. AI analysis is advisory only. Do not paste private keys, Passport sessions, auth tokens or payment credentials into the application. Kite payment execution requires a separately approved, scoped session and an external `kpass` workflow. **Kite can charge a preapproved recurring allowance when a session is absent or expired**; verify allowance status and active session in Passport immediately before any CLI execution. User-entered service prices and evidence are unverified claims.

Official references: https://www.openserv.ai/hackathon-2 · https://www.openserv.ai/ · https://docs.gokite.ai/passport/payments · https://docs.gokite.ai/api-reference

### Important decision isolation rule

A SERV assessment only applies to the exact task, provider, URL and monetary limits it reviewed. Editing any of these while the API is running cancels the browser request and discards late responses; a signed report for an older intent never unlocks a new Kite request. Cancellation does not guarantee the remote inference provider avoided a charge.

Kite's official documentation currently uses different session command forms in the CLI reference and the Payments walkthrough. The generated commands follow [CLI reference](https://docs.gokite.ai/reference/kpass-cli); always inspect your installed `kpass` / `ksearch` version and `--help` before using them with real funds.

## Real x402 candidate (read-only evidence)

A real Kite-catalog candidate, **IP402 GeoIP**, is available in the Decision workspace as an explicitly **UNPAID** example, separate from the three illustrative test fixtures. It uses `GET /v1/geo` with public example IP `8.8.8.8`, catalog service ID `2a41b31ec8665c50f49098a7` and an observed one-cent Base USDC HTTP 402 requirement. The exact URL's live challenge may change.

Run `npm run inspect:ip402` on your own machine for a **no-payment GET** that verifies HTTP 402, x402 version 2, Base USDC token and exactly 0.01 USDC. For a combined no-payment Kite catalog lookup and quote check, run `npm run accept:kite`; see [Kite read-only acceptance](docs/KITE_READONLY_GATE.md). It does not authenticate with Kite, spend USDC, verify provider trust, run SERV or create a session. Any mismatch fails closed. See `docs/IP402_ACCEPTANCE.md`.

## Verified public demo

The demo deployment is at https://spendproof.vercel.app/. It supports policy-only walkthroughs without a wallet, an API key or funds. On 2026-11-04 the production deployment returned HTTP 200 and `/api/status` reported paid SERV disabled and no in-app payment execution.

Run `npm run smoke:live` from a machine with internet access to check the **public deployed** Home and safe API behaviour. This uses anonymous GETs and safe test POSTs only, and never requests SERV credits or a Kite payment. CI runs it on PRs. It does not perform click-through/mobile visual tests or prove live SERV/Kite acceptance.

## Current verification and limits

- The local deterministic decision test suite can run without credentials using `npm test`.
- The builder reported a live SERV smoke, an HMAC-verified signed live decision, localhost browser HTTP/signature verification, and one external Kite x402 payment on November 4, 2026. The operator supplied matching BaseScan Success/USDC Transfer evidence; a reviewer could additionally check raw JSON-RPC receipt and finality.
- Kite service discovery and passkey-approved x402 payment occur externally. A live Kite CLI transaction and activity were reported successful; see the separate paid acceptance report for evidence and independent-verification limits. The one-command `accept:kite` gate still rechecks only the catalog and HTTP 402 quote and never spends USDC.
- HMAC authenticates the complete server-issued decision bundle and does **not** establish merchant identity, on-chain payment, or fulfillment. The audit hash is not anchored to any external log or chain; it proves internal consistency of the signed bundle, nothing more.
- Evidence IDs, evidence URLs and provider claims are still self-declared inputs: the gate counts distinct IDs and checks URL format, but does not verify evidence authenticity or merchant identity.
- The cumulative ledger and approval-nonce store are only as durable as their configured store (see above). On the public Vercel demo the live path is disabled, so no server ledger accumulates there; the tab-local demo ledger is unverified.
- SpendProof currently has no external users, stars or forks. The test suite is self-written; passing it proves the code does what its author intended, not that the design is right. External review is actively wanted — see [CONTRIBUTING.md](CONTRIBUTING.md).
- Illustrative `example.org` providers are fixtures; do not send real payments to them.
- POST paid requests remain blocked until their payload can be explicitly reviewed.

## Deployment

Public demo: https://spendproof.vercel.app/ (paid SERV remains disabled). Keep server-only credentials out of frontend code. Never expose local SERV acceptance credentials in Vercel without durable provider credit controls.

### Workspace design
The interface follows Review → Audit & verify → Kite handoff. The decision overview distinguishes live local preview, recorded checks, graph audit and signed review. Detailed controls, raw graph output and prior acceptance evidence are expandable. The public demo remains credential-free; it does not run a graph or make payments.
