# Contributing to SpendProof

SpendProof is a solo-built, MIT-licensed pre-payment safety gate for AI
agents. It currently has **no external users**. The most valuable
contribution right now is not code — it is a real person trying the demo
and filing an honest issue about what broke, confused them, or failed to
convince them.

## Try it in 10 minutes

1. Open https://spendproof.vercel.app/ and run the free policy check.
   Run it repeatedly: the tab-local demo ledger accumulates against the
   task budget and hard-BLOCKs split payments once the cumulative budget
   is exhausted.
2. Try the three recorded decisions (distinct / repeated / conflicting
   evidence) and the over-spending-cap case.
3. Export the JSON audit and check what it does and does not prove
   (`paymentExecuted: false` — SpendProof reviews, it never pays).
4. Open an issue with what you found. "This claim is not proven" and
   "I could not tell what this does" are first-class feedback.

## Run it locally

```bash
npm install
npm test
npm run typecheck
npm run build
npm run dev
```

No credentials are needed for the test suite or the local demo. Live SERV
inference is off by default and requires your own server-side keys; see
`.env.example` and the README.

## Ground rules

- **No fake engagement.** No star exchanges, no sock-puppet issues, no
  inflated claims. Evidence in this repo must stay exactly as strong as
  it really is.
- **Fail closed.** Any change to policy, ledger, approval or attestation
  code must keep invalid input, tampering, expiry and replay on the
  BLOCK side, with an adversarial test proving it.
- **Honest limits.** If a feature is only as durable as an in-memory
  store, the README and status endpoint must say so.
- **Never commit secrets.** `.env.local` stays local; test fixtures use
  obviously fake values.
- Deterministic code decides; AI analysis is advisory only. SpendProof
  must never represent a proposed or simulated charge as an executed
  payment.

## Good first issues

- An external KV/DB `LedgerStore` adapter (atomic compare-and-append)
  for a hard cross-instance cumulative cap.
- Anchoring the audit hash to an external append-only log.
- Evidence authenticity checks beyond counting distinct self-declared IDs.
- Quickstart friction: anything that took you more than 5 minutes.
