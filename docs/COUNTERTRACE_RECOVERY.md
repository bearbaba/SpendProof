# COUNTERTRACE recovery checkpoint
Status: offline reference only; not a deployed graph or a completed submission.

## Known console state
As reported by the browser session on 2026-12-05 UTC: graph `gr_f0ecc2bb3d162129`, dashboard record `6b13fd992cb9cf4a918cd81e`. The existing ALLOW terminal was damaged by an attempted editor patch; all nine terminal tests returned a syntax error. The recovery paste was not accepted. The prior snapshot reported 14/14 policy tests, 1/1 branch invariant test, 7/9 ALLOW, 8/11 REVIEW and 11/13 BLOCK. These are historical console observations, not current live acceptance. No other graph is created by this commit.

## What this reference does
`graph/countertrace-reference.mjs` is an independently authored pure-JavaScript specification for the policy and terminal audit. It is **not** an export of the console code and is not a drop-in replacement for the current node bindings. The tests use synthetic cases only. No credits, payments or network requests are required. The reference separates original case, agent findings and selected route; terminal recomputes facts from original inputs. Invalid findings cannot substantiate review flags. Conflicting coverage cannot substantiate a shortfall. The existing production adapter intentionally rejects workflow faults and conflicting coverage variants that do not match its stricter contract; no relaxation is proposed in this checkpoint.

## Safe repair sequence
1. Recover and preserve the exact original console source and node bindings before changes. Inspect the existing unchanged REVIEW/BLOCK scripts; do not assume they are identical. Restore the damaged ALLOW node with its original source, preserving INVALID_ANALYSIS_OUTPUT. Use the supported Edit → Done → Overwrite graph workflow only after validating syntax. No HTML-entity reconstruction.
2. Verify the restored saved source after reload and run its existing nine tests. Stop on a syntax regression. Do not edit other nodes until restoration is verified.
3. Compare each remaining failure fixture against the offline reference; adapt to actual node bindings. Keep existing tests and flags. A route mismatch or invalid analysis remains fail-closed.
4. Require all console tests and end-to-end fixture runs before activating protected API acceptance. Resolve the conflicting-coverage contract explicitly rather than hiding discrepancies in the adapter.
5. Verify graph identity, API input mapping, actual response IDs and signature binding. Keep paid public execution disabled. Do not claim live graph integration based on offline tests.

Budget: this reference and its tests spend zero OpenServ credits. No additional browser session or regeneration is needed for offline CI.

## Production release guard
The local compiled-app and deployed public HTTP smoke checks explicitly require `countertraceMode: disabled` as well as `servMode: disabled`. The local smoke process pins both flags to false. A public configuration drift fails the status check before the script attempts POST requests. This is a release safety check, not live graph acceptance. Keep the graph disabled until its saved source, fixtures, and protected API acceptance are verified.
