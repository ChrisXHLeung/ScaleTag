# Standard browser gate and independent diagnosis

Integration contract (draft). Use Node 24, `npm ci`, then `npx playwright install --with-deps chromium firefox webkit` (or just the selected engine on each Linux runner). Run `npm run test:standard` once per `STANDARD_BROWSER` (`chromium` by default, `firefox`, `webkit`). Set `STANDARD_EVIDENCE_PATH` to a distinct writable JSON filename per invocation. Collect even on failure; disable matrix fail-fast and require all three exits to be zero. Missing reports are infrastructure failures. No key in browser jobs or PR jobs.

Report v1: `{schemaVersion:1,browser,startup:"ok"|"failed",cases:[{id,expected,observed,state,retry:0,evidence}]}`. Stable catalog order, exactly one entry per ID. `state` is `pass`, `fail` or `not_run`; launch failure records every case as `not_run` with startup evidence. No retries. Labels and outcomes are finite; no runtime text, URLs, credentials, attachments or browser output. Exit 1 on any failure, including startup, invalid configuration or inability to write evidence.

In an isolated trusted checkout, point `STANDARD_EVIDENCE_PATH` at **one** report and run `npm run test:standard:diagnose`. Scope `OPENAI_API_KEY` only to that step. Use `STANDARD_AI=off` for offline comparison. Advisory exit 0 even on malformed evidence or service failure; never override the original gate. A clean report makes no request.

Isolated demonstrations only: set `STANDARD_FAULT=poll-status` on Chromium, `STANDARD_FAULT=task-reply` on Firefox, `STANDARD_FAULT=startup` on WebKit. These change a test expectation or launch with a missing executable. Unset for recovery. Compare offline and trusted diagnoses against the same saved reports. Keep the fault selection out of the request.
