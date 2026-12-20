# ScaleTag

ScaleTag is an account-free app for small local decisions and exchanges. You can run a poll, ask for help, give away or request an item, post a lost or found notice, or send a one-time encrypted message with Secrex.

[Canada](https://www.scaletag.top/) · [Japan](https://asia.scaletag.top/) · [Feature guide](https://www.scaletag.top/help) · [Privacy and retention](https://www.scaletag.top/privacy) · [Architecture case study](https://www.chriscn.cn/scaletag/)

## Get started

1. Open **Create a post** and choose a type. For public posts, allow GPS and consent to show an approximate area on the map. Choose **Link only** to publish without GPS and share the URL yourself. Anyone with that URL can open it.
2. Share the link or QR code. Public posts can also appear in PostList. Keep the management URL and password so you can edit, change status, or take the post down.
3. Open **Saved links** to find bookmarks stored in this browser for this site address. Opening a saved management URL still requires its password.

Canada and Japan are separate installations. Use the link from the site where the post was created.

## Six core features

### Polls

[Create a poll](https://www.scaletag.top/create) with 2–12 options and a voting window of 1 hour to 7 days. Choose one answer, multiple answers, or availability responses. In an availability poll, voters can mark each option **Works for me**, **If needed**, or **Does not work for me**. Options may include start and end times shown in each visitor’s local time zone.

Choose when people can see the totals. **Organizer first** lets the publisher review aggregates with the management password before voting closes. **After voting closes** hides those counts from everyone until closing. The publisher can enable same-browser edits and withdrawals. Once results are visible, readers can copy the totals or download a result card.

The publisher can confirm a decision and include a meeting location and event times. Readers open the original link to see the decision and download a calendar event when there are times. If the plan changes, download the updated calendar file from that link. [Poll guide](https://www.scaletag.top/help#polls)

```mermaid
flowchart LR
  A["Publisher sets the question and ballot"] --> B["Voter submits a ballot"]
  B --> C["Publisher reviews totals and can confirm a decision"]
  C --> D["Reader opens the result or downloads the event"]
```

### Tasks and replies

[Post a task](https://www.scaletag.top/create/task) with the help you need, the proposed reward, and an optional deadline. Replies show a public message and optional name. Phone or email is entered separately, encrypted in the respondent’s browser using post-quantum hybrid encryption (`ECDH P-256 + ML-KEM-1024`, `HKDF-SHA-384`, and `AES-256-GCM`) and decrypted in the publisher’s browser with the management password. The publisher can select a respondent, reopen the task, mark it completed or closed, or take it down.

A help deadline stops new replies while keeping the original task and earlier replies readable. **Completed** and **Closed** also stop replies. **Take down** removes access to the post and its replies. People arrange the work and any reward directly. [Task guide](https://www.scaletag.top/help#tasks)

```mermaid
flowchart LR
  A["Publisher posts the work and reward"] --> B["Respondent replies and privately shares contact"]
  B --> C["Publisher reviews replies and chooses someone"]
  C --> D["Publisher finishes, closes, or takes down the task"]
```

### Free giveaways

[List a free item](https://www.scaletag.top/create/sale) for direct pickup or pickup by request. Direct pickup can show a public pickup location, a pickup window, and the number of items remaining. For pickup by request, a visitor proposes a time and returns in the same browser. The confirmed browser can view exact directions during the hold.

Marking an item claimed removes it from PostList and hides pickup details from the original link. The publisher can still take down a claimed post. Giveaway links are available for up to 72 hours from publication. [Giveaway guide](https://www.scaletag.top/help#giveaways)

```mermaid
flowchart LR
  A["Giver lists a free item"] --> B{"Pickup method"}
  B -->|Direct| C["Visitor checks directions"]
  B -->|By request| D["Visitor proposes a time"]
  D --> E["Giver confirms one visitor"]
  C --> F["Giver marks the item claimed after pickup"]
  E --> F
```

### Wanted posts

[Request a free item](https://www.scaletag.top/create/wanted). An offer’s message is public. The donor’s phone or email goes in separately encrypted fields. The requester can pick a donor and mark the item received to stop new offers. [Wanted guide](https://www.scaletag.top/help#wanted)

```mermaid
flowchart LR
  A["Requester describes a free item they need"] --> B["Donor offers an item with private contact"]
  B --> C["Requester arranges pickup and marks it received"]
```

### Lost & Found

#### Lost items

[Publish a lost notice](https://www.scaletag.top/create/lost) with a description and approximate place and time. Neighbours can submit an encrypted tip with optional contact details. The owner unlocks tips with the management password and can mark the item recovered. [Lost-item guide](https://www.scaletag.top/help#lost)

```mermaid
flowchart LR
  A["Owner posts a lost notice"] --> B["Neighbour submits a private tip"]
  B --> C["Owner reviews the tips and marks the item recovered"]
```

#### Found items

[Publish a found notice](https://www.scaletag.top/create/found) with the general description. Leave identifying details out of the notice so a claimant can provide them privately. The finder uses the management password to read encrypted claims and contact details. [Found-item guide](https://www.scaletag.top/help#found)

```mermaid
flowchart LR
  A["Finder posts a general description"] --> B["Claimant sends private identifying details"]
  B --> C["Finder checks the claim and arranges the return"]
  C --> D["Finder marks the item returned"]
```

### Secrex

[Send a one-time encrypted message](https://www.scaletag.top/secrex). Choose an unread lifetime of 15 minutes, 1 hour, 1 day, or 7 days. Send the link or QR code and the share password through separate channels. Keep the separate revocation code if you might need to cancel before anyone opens it.

The first successful unlock starts one reading session of up to five minutes, capped by the original expiry. The recipient can end it early with **End and destroy**. Secrex messages stay out of PostList and the post archive. [Secrex guide](https://www.scaletag.top/help#secrex)

```mermaid
flowchart LR
  A["Sender encrypts text and shares link and password separately"] --> B["Recipient unlocks one session"]
  B --> C["ScaleTag removes the encrypted message at destruction or expiry"]
```

## Find, manage, and save

| Use | What to do |
| --- | --- |
| [PostList and map](https://www.scaletag.top/help#discovery) | Search public text, filter by type or status, or look for upcoming pickups. Nearby browsing can use GPS or the area you choose on the map. A public filter link contains the selected type, status, and pickup filter. |
| [Publication](https://www.scaletag.top/help#publishing) | Publish publicly with approximate map placement, or use a link-only post. Uploaded photos are re-encoded to strip metadata. Visible details remain visible. |
| [Manage a post](https://www.scaletag.top/help#manage) | Unlock using the saved management address and password. Edit supported fields, update status, or take down the post. **Copy to new draft** starts with selected public text and, for polls, choices. |
| [Saved links](https://www.scaletag.top/help#saved) | Save a post, management address, or public task reply in this browser. Search or filter saved links, copy a URL, or remove a link and undo the latest removal. |
| [Install and offline](https://www.scaletag.top/help#offline) | Install from a supported browser. The offline screen can show saved addresses. Reconnect to open live posts or submit changes. |
| [Reporting](https://www.scaletag.top/help#reports) | One report per post and browser cookie. Six distinct reports freeze a post. Collection of reasons and manual review are disabled by default. |
| [Visit counts](https://www.scaletag.top/help#visits) | The site and public post footers show distinct browsers over the last 7 and 30 days. Regional totals are independent. |

[Privacy and retention](https://www.scaletag.top/privacy) explains what viewers can see, how management credentials and encrypted replies work, and how long active records and backups are retained.

## Production architecture

```text
Browser ─ HTTPS ─ Cloudflare Tunnel ─ Nginx on OCI host in each region
                                       ├─ app1 (primary) ─┐
                                       └─ app2 (standby) ─┴─ encrypted SQLite
```

- **Ingress and runtime.** Canada and Japan each run a separate installation. In each region, Nginx forwards to two Node.js 24 containers on the same host. The primary and standby share local storage. This provides app-instance failover, with the host and local disk as shared failure points.
- **Storage.** SQLite is the production store. The `posts.id` primary key identifies each post, and `posts.document` contains its full JSON record, including uploaded images. SQLite transactions protect state changes, voting and like deduplication, and shared rate limits.
- **Encryption.** SQLCipher encrypts SQLite pages on disk. Both instances receive the database key from root-managed host configuration at runtime. Daily backup exports use authenticated AES-256-GCM encryption. Administrators with the necessary access can read application records, which contain ciphertext for browser-encrypted reply contacts. See [encryption and recovery](docs/encryption.md) for the storage formats and restore tools.
- **Delivery.** Standard releases follow a two-workflow pipeline:
  1. **Test, build, and publish ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).** On GitHub-hosted `ubuntu-latest` runners, the `test`, `container`, and `ha` jobs run syntax checks (`npm run check`), production dependency auditing (`npm audit --omit=dev --audit-level=high`), Node unit, security, and privacy tests (`npm test`), Python unit tests, Playwright browser tests (including report-freeze and task contact privacy checks), container smoke tests, and HA failover integration tests. Only after all test jobs pass on `main` (on push or `workflow_dispatch`) does the `publish` job build the multi-platform image (`linux/amd64,linux/arm64` by default) and upload it to Docker Hub tagged by exact commit SHA.
  2. **Pull and deploy ([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), [`deploy/deploy.sh`](deploy/deploy.sh)).** Triggered by a successful `Build and Publish Image` run on `main` (or `workflow_dispatch` on `main`), the self-hosted runners for Canada (`[self-hosted, ocihost]`) and Japan (`[self-hosted, ocijphost]`) check out that commit, reject stale revisions that no longer match `main`, and run [`deploy/deploy.sh`](deploy/deploy.sh) to pull the prebuilt commit-SHA image, run a pre-deployment backup when `scaletag-backup.service` is installed, update the standby (`app2`) before the primary (`app1`), verify `/readyz` on each slot and ingress, and roll back to the previous slot images if readiness checks fail. Host environment and backup configuration live outside the public application repository.

## Traffic and publication statistics

Canada and Japan count independently. The homepage footer counts distinct browsers for the site, and a public poll, task, or giveaway footer counts distinct browsers for that post. Each browser contributes once to each 7-day or 30-day window. Reloading updates the last visit. The count uses a random 30-day browser cookie, with separate hashes for the site and individual posts. Browsers that clear the cookie are counted again. Visits use successful public HTML requests, including visits without JavaScript. They exclude API and asset requests, management pages, Secrex share links, failed requests, and recognized browser prefetches. Counters use UTC hour buckets and include the current hour plus the preceding 167 or 719 hours. Deduplicated counts begin when the visitor counter starts collecting. Older raw page-view records age out under the same 30-day policy.

- `GET /api/visits` returns `days7` and `days30` for the current site.
- `GET /api/visits/{poll|task|giveaway}/{id}` returns the same fields for a public post.
- `GET /api/stats` is an operations endpoint on each installation's local ingress. On either host, query it with `curl --fail http://127.0.0.1:3000/api/stats`. The response contains the site origin, the collection start and snapshot timestamps, and the visit and publication counts for both windows. Publication counts cover creations within each period. A destroyed Secrex still contributes to the aggregate creation count. The endpoint returns no secret IDs or contents.

The existing Kuma Push monitor for each region displays four space-separated pairs for site visits, polls, tasks, and giveaways. Each pair shows the 7-day count followed by the 30-day count, such as `2/2 1/1 0/0 3/3`. The collector preserves the health status and response time and falls back to the original message if statistics cannot be read.

## Browser encryption for task reply contacts

ScaleTag encrypts the separate phone and email fields of a task reply in the reply author's browser. The publisher can decrypt them in their browser with the task management password. The reply author does not need that password. This protection applies to those contact fields, not to the whole post or reply: the task content, reply name and reply message are public. Do not put private contact information in a public name, message, image or other public field.

**Publishing a task.** In a secure browser context, Web Crypto generates a 32-byte random management password (shown as 64 hexadecimal characters), an ECDH P-256 key pair, and an ML-KEM-1024 key pair from a 64-byte random seed for the task. The browser derives an AES-256-GCM wrapping key from the password with HKDF-SHA-384 and a random 16-byte salt, then encrypts the P-256 private key and ML-KEM-1024 seed with a random 12-byte nonce. The hybrid task public key is authenticated as additional data. The browser sends the public key, encrypted private-key envelope and a separately derived authentication credential to the server; it does not send the management password itself for task authentication. Save both the management URL and password. The password is not embedded in the URL.

**Sending a reply.** The sender's browser retrieves the task public key, generates a fresh ephemeral ECDH P-256 key pair, and encapsulates a shared secret to the task's ML-KEM-1024 public key (or uses ECDH-only for existing v1 tasks). It combines the ECDH and ML-KEM-1024 shared secrets using HKDF-SHA-384 to derive an AES-256-GCM key. A fresh 12-byte nonce is used as the HKDF salt; the public keys, KEM ciphertext, and task ID are included in the derivation context and authenticated data. The browser encrypts the provided phone and/or email as JSON and sends the ciphertext, nonce, ephemeral public key, and KEM ciphertext to the server. The server stores the encrypted contact envelope; the sender need not know the task password.

**Viewing contacts.** The publisher enters the password on the management page. The browser derives an authentication credential and sends it to the server over HTTPS. After verifying it, the server returns management data including the wrapped task private key and encrypted reply contacts. The browser derives the wrapping key from the password, decrypts the task private key material, repeats the ECDH key agreement and ML-KEM-1024 decapsulation for each v2 reply (or ECDH-only for v1 tasks and replies), and decrypts the contact locally. AES-GCM checks integrity; an incorrect password or altered authenticated data causes decryption to fail. The publisher can copy, save or share the resulting plaintext.

**Authentication and encryption have different jobs.** The browser derives the task authentication credential from the same random password using HKDF-SHA-256 with a separate label. The server stores an Argon2id verifier of that credential and uses it to authorize management requests. The credential grants management API access, but it is not the wrapping key and does not by itself decrypt the contacts. Database page encryption and encrypted backups are additional storage protections; possessing stored records or storage keys alone does not provide the task password or plaintext contact fields. Both envelopes are versioned, binary components are Base64 encoded, and AES-GCM uses a 128-bit authentication tag.

**If the password is lost.** ScaleTag cannot reset the task password or recover the encrypted contacts from stored data or backups. Keep the password safe; anyone with it can derive the management credential and decrypt the contacts. HTTPS protects data in transit. Browser-side encryption depends on the code and environment running in the browser and does not protect information a participant discloses elsewhere.

### Cryptographic details

Reply authors can send a phone number or email address without knowing the publisher’s password. The public task key lets a reply author encrypt those fields before sending them, so the application database and backups hold contact ciphertext. The reply name and message remain public. The implementation uses Web Crypto and pure-JS ML-KEM-1024 in a secure browser context. See [`public/task-crypto.js`](public/task-crypto.js) and [`public/ml-kem-1024.js`](public/ml-kem-1024.js).

1. **Publish.** The browser generates the task management password from 32 random bytes (256 bits) and encodes it as 64 hexadecimal characters. For v2 tasks, it generates a per-task ECDH P-256 key pair (SPKI/PKCS#8) and an ML-KEM-1024 key pair from a 64-byte random seed, encoding the v2 `contactPublicKey` as `0x02 || uint16BE(spkiLen) || spki || mlKemPublicKey` (1,662 bytes for P-256). HKDF-SHA-384 derives an AES-256-GCM key from the password bytes using a random 16-byte salt and the `scaletag:task:private-key-wrap:v2` label. The browser encrypts the length-prefixed PKCS#8 private key and 64-byte ML-KEM-1024 seed with a random 12-byte nonce and authenticates `contactPublicKey` as additional data (`scaletag:task:private-key-aad:v2:<contactPublicKey>`). It sends the public key, wrapped private key and a separately derived authentication credential to ScaleTag. The task password stays in the browser during publication and management and stays out of the URL.
2. **Reply.** The sender’s browser gets the task public key and auto-detects v1 or v2. For v2 tasks, it creates a fresh ephemeral ECDH P-256 key pair and encapsulates an ML-KEM-1024 shared secret against the task's ML-KEM-1024 public key. It concatenates the 32-byte ECDH shared secret and 32-byte ML-KEM-1024 shared secret, then uses HKDF-SHA-384 with the 12-byte random AES-GCM nonce as salt and the SHA-384 transcript digest (`scaletag:task:reply-contact-key:v2:<sha384Hex>`) as info. AES-256-GCM encrypts the phone and email JSON with the unhashed public keys, KEM ciphertext, and task ID as additional authenticated data. The server stores the sender’s ephemeral public key, KEM ciphertext, nonce and ciphertext. Both encryption envelopes are versioned (`v1` ECDH-only remains supported for reading and replying to existing v1 tasks) and encode binary fields in Base64. AES-GCM uses the Web Crypto default 128-bit authentication tag.
3. **Manage.** After verifying the separate authentication credential, ScaleTag returns the wrapped private key and encrypted reply contacts. The publisher’s browser uses the password to unwrap the private key material, repeats the ECDH key agreement and ML-KEM-1024 decapsulation for each reply (or ECDH-only for v1), and displays the decrypted contacts. Save the management URL and password when publishing. If you lose the task password, ScaleTag cannot reset it or recover the encrypted contacts, even from a backup.

Access to stored records or storage encryption keys alone leaves the new contacts encrypted. The task publisher can save or share contacts after viewing them.

## Secrex one-time encrypted secrets

Secrex ([`/secrex`](https://www.scaletag.top/secrex), [`/create/secrex`](https://www.scaletag.top/create/secrex)) lets users share sensitive text (up to 12,000 bytes plaintext) for a single reading session without creating an account or appearing in `PostList`. Because Secrex uses pure symmetric 256-bit `AES-256-GCM` encryption with no asymmetric key exchange, it is inherently quantum-resistant. In production, both regional sites also enforce **TLS 1.3** with post-quantum hybrid **`X25519MLKEM768`** key exchange and post-quantum Cloudflare Tunnels (`--post-quantum`). See [`public/secrex-crypto.js`](public/secrex-crypto.js), [`public/secrex.js`](public/secrex.js), [`src/secrex.js`](src/secrex.js), and [`src/secrex-store.js`](src/secrex-store.js).

1. **Client-side encryption and key separation (`secrex-v1`).** In a secure browser context, Web Crypto generates a 16-byte random ID (22 base64url characters), a 32-byte random share password (43 base64url characters), and a fresh 256-bit data encryption key (DEK). Using HKDF-SHA-256 with the raw ID bytes as salt, the browser derives two separate keys from the password:
   - A 32-byte claim credential (`secrex-v1-claim`) sent to the server for access verification.
   - A 256-bit AES-GCM wrapping key (`secrex-v1-wrap`) that stays in the browser.
   The browser encrypts the plaintext with the DEK (`AES-256-GCM`, 12-byte random nonce) and wraps the DEK with the wrapping key (`AES-256-GCM`, 12-byte random nonce). Both ciphertexts authenticate length-prefixed AAD binding `secrex-v1`, the secret ID, and the purpose (`body` or `wrap`).
2. **Split delivery.** The browser displays `/secrex/<id>`, a QR code (`/api/secrex/<id>/qr.png`), and the generated share password. Neither the URL nor the QR code carries the password or wrapping key; senders should transmit the link/QR code and the password through separate channels.
3. **Server verification, single session, and destruction.** `SecrexStore` stores the ciphertext envelope and an Argon2id v1.3 verifier (`m=65536` KiB, `t=3`, `p=1`, 16-byte random salt) of the claim credential in a dedicated `secrex.sqlite` database (`PRAGMA secure_delete=ON`), deliberately excluded from the ScaleTag post archive. On `POST /api/secrex/:id/claim`, the first valid claim and random 32-byte session token lock the record inside an immediate SQLite transaction for up to 5 minutes (`sessionMs = 300000`), capped at the sender’s original expiry and rejecting competing devices or tabs. A successful **End and destroy** request (`POST /api/secrex/:id/end`) deletes the payload row. Closing the reading page clears the displayed text. Server cleanup deletes the payload when the 5-minute session or the chosen unopened lifetime expires (seven days by default). Deletion leaves only minimal metadata (`id`, `created_at`, `state`, `finished_at`) in `secrex_history`.

4. **Sender revocation.** A private code lets the sender revoke an unopened secret. The server stores a verifier for the independently generated random code. Revocation competes with the first valid claim in a database transaction and cannot retrieve or decrypt a payload. Keep the code separate from the recipient link and password.

## Argon2id management passwords

For tasks, the browser derives a 256-bit authentication credential from the decoded password bytes using HKDF-SHA-256, the fixed salt `scaletag:task:hkdf-salt:v1` and the separate label `scaletag:task:auth-key:v1`. It sends the credential as 64 hexadecimal characters at publication and when requesting management data or changing task status. The credential grants access to the management API. Decrypting the new contact ciphertext requires the private key protected by the task password.

For new polls and giveaways, the server generates a separate 32-byte random password, encodes it as 64 hexadecimal characters and returns it once in the uncached creation response. The browser sends that password for verification. Polls created before management was introduced retain their original public links and voting behavior. Both flows send the management credential in a same-origin JSON POST over HTTPS in production. The management page can copy the URL and password together as text.

### Hashing parameters

ScaleTag uses [@node-rs/argon2](https://github.com/napi-rs/node-rs/tree/main/packages/argon2) to produce an [Argon2id v1.3](https://www.rfc-editor.org/rfc/rfc9106) verifier for a task authentication credential or a poll or giveaway management password. The production SQLite post document stores the verifier in `manageKeyHash` as a PHC string containing the algorithm, version, parameters, salt and derived hash.

| Setting | Value |
| --- | --- |
| Variant and version | Argon2id, `v=19` (0x13) |
| Memory | `m=19456` KiB (19 MiB) per operation |
| Time cost | `t=2` passes |
| Parallelism | `p=1` lane |
| Salt | 16 random bytes generated separately for each verifier |
| Derived hash | 32 bytes |

### Verification and compatibility

The server checks the submitted credential’s format, then verifies it before opening the SQLite write transaction. It rechecks the current post and its verifier inside the transaction before returning private information or changing state. Each application process permits two concurrent Argon2 operations. Excess work receives HTTP 429. Public responses omit the verifier.

The server also supports older management links with SHA-256 verifiers. SQLCipher separately encrypts the SQLite database pages at rest.

## Data and retention

- Pickup requests store the proposed time and a hash of a random, per-giveaway browser cookie. Requesters are not asked for contact details. The pickup address remains private during the giveaway and is served only to the publisher and the selected browser during an active hold.
- Poll votes use a per-poll random cookie. Likes, replies and reports share a separate per-post random cookie. Server-side deduplication uses hashes. Vote hashes are cleared after voting ends. The application has no account or fingerprinting system and does not keep HTTP access logs. Infrastructure providers and host security logs can still process connection information.
- Each browser cookie can report a post once. A sixth distinct report freezes the post, including its detail page and management access, and removes it from the list and map. The default mode keeps the post frozen through its regular retention period.
- Uploaded photos are re-encoded and their metadata is stripped. Anything visible in a photo remains visible to viewers. External HTTPS images load on request from their hosts. The optional map uses OpenFreeMap, which receives requests from the viewer’s browser.
- The installable app caches selected interface assets and a generic offline page. It does not cache private management data or queue offline submissions.
- The service removes posts from active storage at day 30, with cleanup running on startup and approximately every 30 seconds during normal operation. Backups may contain earlier copies. Each backup is retained for up to 90 days after the backup was made, so the last archived copy of a post may remain for about 120 days after publication. Recovery preserves original expiry dates.

## Optional report review

The default `SCALETAG_REPORT_REVIEW=0` keeps anonymous reports and automatic freezing. To collect report reasons and allow review on a SQLite deployment, set `SCALETAG_REPORT_REVIEW=1` in its environment configuration and recreate the application containers. New reports still use the same freeze threshold. The public site sees the reason selector, while category totals stay in the server database.

An administrator can use the running container's existing database permissions. The following commands use the HA Compose project:

```bash
docker compose -f compose.ha.yaml exec -T app1 node src/report-review.js list
docker compose -f compose.ha.yaml exec -T app1 node src/report-review.js show POST_ID
docker compose -f compose.ha.yaml exec -T app1 node src/report-review.js photo POST_ID 1 > photo.png
docker compose -f compose.ha.yaml exec -T app1 node src/report-review.js restore POST_ID
```

The `show` command lists photo numbers and formats. Use the original format when saving a photo for local inspection. The review tool does not fetch external image links. Restoring clears the active reports on that post and leaves its original expiration and publication settings in place. Frozen posts that have already expired or were withdrawn stay unavailable.

## Run locally

Use Node.js 22 or later. Native development defaults to the single-writer JSON store and serves HTTP on loopback.

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3-multiple-ciphers
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Configure the app with environment variables listed in [`.env.example`](.env.example). Production requires an HTTPS `PUBLIC_ORIGIN`. Use a separate data directory for local tests.

- [`compose.yaml`](compose.yaml) runs the single-instance development topology.
- [`compose.ha.yaml`](compose.ha.yaml) defines Nginx and two instances sharing SQLite.
- [HA setup and migration reference](docs/ha-demo.md) describes the Compose topology and historical conversion steps.

## Verification

```sh
npm run check
npm test
npx --no-install playwright install chromium
npm run test:pwa
npm run test:map
npm run test:tasks
npm run test:secrex
npm run test:sales
npm run test:locale
npm run test:standard
node --test test/reports.browser.mjs test/poster.browser.mjs test/task-contact-privacy.browser.mjs
python3 -m unittest discover -s test -p '*_test.py' -v
```

For container and failover checks, follow the [GitHub Actions workflow](.github/workflows/ci.yml). Tests use disposable data, so they can exercise expiry, private replies, Argon2id verification and recovery without touching production records.

### Standardized browser cases

[`test/fixtures/standard-cases.json`](test/fixtures/standard-cases.json) contains **initial** synthetic cases drawn from the documented poll and task workflows, not owner-specified acceptance cases. The Playwright suite checks publication, an availability vote with organizer-first hidden totals, and a link-only task's public details and reply form. Add owner cases to the appropriate fixture array with fixed inputs and explicit expected outputs, and add each reviewed, non-sensitive synthetic case ID to the allowlist in [`test/standard-evidence.mjs`](test/standard-evidence.mjs); extend [`test/standard.browser.mjs`](test/standard.browser.mjs) for new interaction types. Never add real personal data, credentials, or production URLs. The suite uses disposable local data and blocks external browser requests.

CI runs these deterministic assertions on pull requests and main. After the standardized suite passes or fails on a trusted main push or manual main run, a separate advisory step automatically requests guidance from OpenAI's Responses API; it sends only allowlisted synthetic case IDs with fixed expected and observed outcome labels (`pass`, `fail`, or `not_run`), not logs, screenshots, fixture contents, or private data. These labels describe each case's assertion flow; fixture cleanup errors remain visible in the normal test result. It uses the existing `OPENAI_API_KEY` secret only in that step and requests [`gpt-6.1-terra`](https://developers.openai.com/api/docs/models/gpt-6.1-terra), without tools or browser/shell access. Guidance cannot change the test result. Missing or invalid evidence, missing key, lack of model access, API errors and timeouts are reported without response details; API access is not established until a trusted run actually invokes it.

## Public text filtering and attribution

ScaleTag blocks terms from the bundled `data/ldnoobw` lists (`en`, `zh`, `fr`, `fr-CA-u-sd-caqc`) server-side across all user-created public text (poll titles, descriptions, signatures, and options; task titles, descriptions, rewards, and signatures; giveaway titles, descriptions, pickup locations, and signatures; and public reply names and messages). The upstream lists in `data/ldnoobw` are kept unmodified; at load time, single Han-character entries and letterless digit entries (such as `13.`) are generically omitted so normal Chinese phrases (such as `牛奶` or `安全性`), numbered items, and dates are not blocked, while multi-character Chinese entries and letter-bearing mixed terms remain active. Latin and digit edges enforce script-aware word boundaries to avoid matching substrings inside innocent words (such as `class`, `document`, `posting`, or `Peter`), while multi-character Chinese terms match within unspaced text.

**Coverage limitations:** Filtering is strictly lexical against those four static snapshots; it does not catch obfuscations (leetspeak, inserted separators, homoglyphs), context-dependent abuse, images, or end-to-end encrypted private task contacts. Because single Han-character entries and letterless digit entries (`13.`) are omitted to prevent false positives on benign Chinese compounds and numbers, standalone single-character Chinese profanity and standalone `13.` are not automatically blocked unless covered by a retained multi-character entry; standalone cross-language homographs may still be blocked. See [public text filtering documentation](docs/word-filter.md) for full details and limitations.

**Attribution:** The wordlists in [`data/ldnoobw/`](data/ldnoobw/) are unmodified upstream files from [List of Dirty, Naughty, Obscene, and Otherwise Bad Words (LDNOOBW)](https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words), used under the [Creative Commons Attribution 4.0 International License (CC BY 4.0)](data/ldnoobw/LICENSE) (`https://creativecommons.org/licenses/by/4.0/`) and provided "AS-IS" without warranties.

## License

[MIT](LICENSE) (application code; wordlists in `data/ldnoobw/` are CC BY 4.0)
