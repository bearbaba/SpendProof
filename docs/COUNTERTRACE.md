# COUNTERTRACE — SpendProof Expansion Round
One SpendProof workspace, one saved graph, no payment execution.

## Workflow
Existing local policy + server ceiling → saved COUNTERTRACE graph (Agent / Script / Decision / terminal audit) → independently validate graph audit → only ALLOW can continue to the existing signed SERV risk review → separately verified Kite Passport handoff.

The graph receives the current purchase intent, the submitted provider claim, integer cents and an explicit owner-authorization declaration. Its evidence count is a count of distinct submitted identifiers, not independent verification. The user declaration is not an authenticated owner identity or permission to pay. No tools, wallet keys or payment execution are supplied to the graph. A BLOCK or REVIEW prevents the signed risk review. A network failure, malformed graph output or discrepancy fails closed. The graph receipt is exported with the report; its digest is part of the signed policy and is checked by /api/verify.

## Configuration and acceptance
Use the same SERV API key and existing server-only access code, model and signing secret. Obtain the **exact** gr_ model identifier from the saved graph's integration panel, not by guessing from the dashboard URL. Set SERV_COUNTERTRACE_MODEL and SPENDPROOF_ENABLE_COUNTERTRACE=true, alongside SPENDPROOF_ENABLE_LIVE_SERV=true, only in a protected environment with a provider credit cap. The graph uses POST https://inference-api.openserv.ai/v1/responses with non-streaming input. The structured case is user data, not system instructions. The app makes at most one graph call and, only on ALLOW, one separate risk review. No automatic retries. Process-local rate limiting is not a durable quota.

References: https://console.openserv.ai/graphs/docs and https://console.openserv.ai/docs/api/responses

## Tests
npm test, npm run typecheck, npm run build, npm run smoke:production. Mocked graph tests verify the adapter, not a live graph. Before enabling a public release, execute a protected live case using the exact configured graph model; verify response identity, audit, owner false BLOCK, duplicate IDs, conflicting IDs, injection, equal budget, repeated clean input, and signed-review verification/tamper rejection. Confirm the input mapping in the live API and that no payment executes. Record actual response IDs, timestamps, costs and outputs. Do not use screenshot-only evidence to claim API acceptance.

The public deployment must keep paid inference disabled until credentials and provider-side credit controls are established. No form submission or X post is implied by a code commit.
