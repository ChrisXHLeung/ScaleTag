# Standard browser gate

The standardized suite is **exactly ten fixed samples**, including the two original scenarios. CI runs the same ten in Chromium, Firefox and WebKit, plus the [126 existing Chromium checks](../test/legacy-manifest.json) in nine independent groups. The samples represent selected business outcomes; they do not claim exhaustive coverage.

| ID | Fixed input and required outcome |
| --- | --- |
| `poll-availability` | Publish an organizer-first availability poll (HTTP 201); confirm the vote without exposing results. |
| `task-link-only` | Publish the bookshelf task link-only; show management to the owner and details plus reply form to a separate visitor. |
| `task-discovery-twins` | Publish public and unlisted tasks with the same title; only the public ID appears in discovery. The unlisted link returns 200 with `noindex`; its visits endpoint returns 404. |
| `sale-two-managers` | Two owner contexts read four items; wrong key is refused, changing to two and replaying the same change succeed, and a stale different change returns 409. Stock stays at two. |
| `pickup-window-reapply` | Apply at +30 min inside a +5 min to +2 h window; move it to +3–5 h, verify no pending request, then apply at +4 h in the same browser. |
| `poll-organizer-expiry` | Cast one vote in a one-hour organizer-first poll. Check the private 1–0 tally and hidden public count before expiry, then the same public count exactly at expiry. |
| `sale-ui-claimed` | Publish 99 moving boxes; set stock to zero in management and verify the claimed state and hidden pickup directions. |
| `wanted-reply` | Publish a free-item request. A donor's message appears publicly while the owner can decrypt the separate synthetic contact. |
| `found-private-claim` | A claimant submits private proof and contact. The visitor sees only the claim count; the owner can decrypt both fields. |
| `secrex-destroy` | Open the synthetic message in a separate context with its share password, then destroy it and verify the content is removed. |

Sources and stable IDs are in [`test/standard-matrix.mjs`](../test/standard-matrix.mjs); outcomes are asserted in [`test/standard-actions.mjs`](../test/standard-actions.mjs). Generated IDs are matched by format and reused through the public routes. Time is checked against the fixture clock. Refused inventory writes must leave the stored document unchanged.

## CI and evidence

Node 24, project dependencies, and pinned Playwright browsers are required for browser tests. Each standard job runs `npm run test:standard` with `STANDARD_BROWSER=chromium|firefox|webkit` (Chromium by default) and a unique `STANDARD_EVIDENCE_PATH`. Legacy jobs call `node test/legacy-browser.mjs <group>` directly with a separate path. A failed browser or group does not cancel its peers. The deterministic gate requires all 12 valid, clean reports and successful upstream jobs. Image publishing requires that gate along with unit, container and HA checks.

Standard v1 JSON: `{schemaVersion:1,browser,startup,cases:[{id,expected,observed,state,retry,evidence}]}`. Startup failures mark all ten `not_run`; missing or invalid files use `report-unavailable`, which does not imply a launch attempt. Legacy v1 JSON: `{schemaVersion:1,kind:"legacy",browser:"chromium",group,expected,passed,failed,skipped,cancelled,todo,state,stage,code}`. Pass requires the exact manifest count without skips, cancellations or todos. Any missing or invalid legacy file becomes `fail/runner/incomplete`. No raw artifacts are uploaded.

The independent diagnostic is `node test/standard-assistant.mjs` (also `npm run test:standard:diagnose`) with `STANDARD_EVIDENCE_PATH` set to one report. It needs only Node 24 and the trusted repository files, emits one compact JSON line prefixed `Standard diagnostic (advisory only): `, and exits 0. The CI job uses the same diagnostic function with the validated data. Only `push` or manual events on the exact upstream `main` commit are eligible for the isolated secret-bearing job, and only after the browser gate fails. PR and non-main diagnosis is offline. No raw logs, model text or tool controls are sent or saved; the model receives fixed failed IDs and labels and must return an evidence-supported code or `unknown`. The timeout is 30 seconds, and `STANDARD_AI=off` disables requests.

For explicitly authorized non-main, no-key drills, the workflow accepts one standard failure (`chromium:poll-status`, `firefox:task-reply`, `webkit:startup`) or a legacy group. The equivalent runner variables are `STANDARD_FAULT` and `LEGACY_FAULT`; unset them for normal checks.
