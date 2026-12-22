# ScaleTag Secrex Go CLI (`cli/`)

Standalone, zero-dependency Go client for [ScaleTag Secrex](https://scaletag.top/secrex) one-time end-to-end encrypted secrets.

This module is **100% bidirectionally interoperable** with the ScaleTag Web client (`public/secrex-crypto.js` and `public/secrex.js`):

- Secrets created by `secrex send` (text, optional title, up to 3 attachments, lifetime, and sender revocation) can be opened, decrypted, ended, or revoked in ScaleTag Web.
- Secrets created in ScaleTag Web can be claimed, decrypted (including legacy raw text, v1 single-file bundles, and v2 multi-file bundles), ended, or revoked by this CLI.

## Requirements & Standalone Build

- **Go 1.22+** (standard library only — zero third-party dependencies, no `go.sum`)
- **`curl`** available on `PATH` at runtime (used exclusively for HTTPS transport)

Build from the `cli/` directory:

```sh
cd cli
go build -o secrex ./cmd/secrex
```

Or build all packages:

```sh
cd cli
go build ./...
```

## Subcommands & Secure Usage Examples

To prevent secrets from leaking into shell history or process lists (`ps`), **no CLI flag accepts raw plaintext, titles, passwords, session tokens, revoke codes, or URL `#fragment` values**. All sensitive values are supplied via files (`0600`) or stdin (`-`).

### 1. `send` — Encrypt and create a one-time secret

```sh
# Encrypt a message from stdin and save share URL, password, and private revoke record to 0600 files
printf '%s' 'Database staging credential' | \
  ./secrex send \
    --message-file - \
    --expires 1h \
    --url-out ./share.url \
    --password-out ./share.pass \
    --revoke-out ./revoke.json

# Encrypt a message with optional title and up to 3 attachments (max 1 MiB each)
./secrex send \
  --title-file ./title.txt \
  --message-file ./note.txt \
  --attach ./cert.pem \
  --attach ./config.json \
  --expires 7d \
  --host scaletag.top
```

Supported `--expires` lifetimes (matching `src/secrex.js`): `15m` (`15`), `1h` (`60`), `1d` (`1440`), `7d` (`10080`, default).

### 2. `receive` — Claim a reading session and decrypt a secret

Plaintext is **never** printed or written unless you explicitly specify an output target (`--out`, `--stdout`, `--title-out`, `--attachments-dir`, or `--session-out`).

```sh
# Decrypt text to a 0600 file, save attachments to a dedicated directory, and destroy immediately
mkdir -m 0700 ./received-files
./secrex receive \
  --url-file ./share.url \
  --password-file ./share.pass \
  --out ./decrypted.txt \
  --attachments-dir ./received-files \
  --end

# Decrypt text to stdout and save the active reading session (0600) to end manually later
./secrex receive \
  --url-file ./share.url \
  --password-file ./share.pass \
  --stdout \
  --session-out ./session.json

# Share URL file carrying an optional #<password> fragment (fragment stays local and is never sent over HTTP)
./secrex receive \
  --url-file ./share-with-fragment.url \
  --out ./decrypted.txt \
  --end
```

### 3. `end` — End and immediately destroy a claimed reading session

```sh
# Using the JSON session file saved by receive --session-out
./secrex end --session-file ./session.json

# Or using a raw session token file paired with the share URL file
./secrex end --url-file ./share.url --session-file ./raw-session.tok
```

### 4. `revoke` — Revoke an unopened secret

```sh
# Using the JSON revoke file saved by send --revoke-out
./secrex revoke --revoke-file ./revoke.json

# Or using a plain ScaleTag Web private revoke code (<id>.<revokeSecret>) stored in a 0600 file
./secrex revoke --revoke-file ./web-revoke-code.txt --host scaletag.top
```

### 5. `help` — Global and per-command help

```sh
./secrex --help
./secrex help send
./secrex receive --help
```

## Exit Codes

| Exit Code | Constant | Meaning |
| --- | --- | --- |
| `0` | `ExitOK` | Command completed successfully. |
| `2` | `ExitUsage` | Invalid CLI arguments, flags, input format, URL/origin validation error, or local payload limit error. |
| `3` | `ExitNetwork` | Network, `curl` execution, DNS, TLS/certificate verification, timeout, redirect, or transport error. |
| `4` | `ExitServer` | Server business/state error (e.g., `404` unavailable/expired/already claimed/wrong credential, `409` conflict, `429` busy/rate limited, `503` at capacity). |
| `5` | `ExitCrypto` | AEAD authentication/decryption failure, gzip decompression/bomb check failure, or decrypted bundle integrity error. |
| `6` | `ExitFile` | Local file I/O error, permission error, existing-file collision, symlink rejection, or attachment path-safety violation. |

## Protocol Alignment (`secrex-v1`)

- **Crypto primitives (Go standard library only)**:
  - RFC 5869 HKDF-SHA-256 (`crypto/hmac` + `crypto/sha256`, compatible with Go 1.22+) with `salt = idBytes (16 B)` and `IKM = passwordBytes (32 B)`.
  - `claim = base64url(HKDF(info="secrex-v1-claim", L=32))`, `wrapKey = HKDF(info="secrex-v1-wrap", L=32)`.
  - AES-256-GCM (`12 B` random nonces, `16 B` tag) with length-prefixed big-endian AAD `[len][secrex-v1][len][id][len][body|wrap]`.
  - Independent sender revocation: random 32-byte secret, revoke code `<id>.<secret>`, and SHA-256 verifier `base64url(SHA-256("scaletag:secrex:revoke:v1:" + id + ":" + secret))` sent in `X-Secrex-Revoke-Verifier` on create (`POST /api/secrex/`); actual `revoke` secret is sent only in the JSON body on `POST /api/secrex/<id>/revoke`.
- **Bundle framing & limits**:
  - v2 bundle header magic `\x00SXF\x02\x01\xff\xfe` + gzip-compressed `[uint32BE(headerLen)][headerJSON][fileBytes...]`.
  - Full backward-compatible decryption for v1 (`0x01`) single-file bundles and legacy raw UTF-8 secrets.
  - Limits: title `<= 120` UTF-16 code units / `480` UTF-8 bytes, text `<= 12,000` UTF-8 bytes, up to `3` attachments `<= 1 MiB` each, ciphertext body `<= 3,300,000` bytes, bounded gzip decompression `<= 3,166,400` bytes.
- **API endpoints** (`POST`, `Origin` matched to host, `Content-Type: application/json`, `Accept: application/json`):
  - `POST /api/secrex/` (`201 Created`)
  - `POST /api/secrex/<id>/claim` (`200 OK`)
  - `POST /api/secrex/<id>/end` (`204 No Content`)
  - `POST /api/secrex/<id>/revoke` (`204 No Content`)

## Network Security & Privacy Guarantees

- **Strict official endpoint allowlist**: Communicates **only** over HTTPS port `443` with `https://scaletag.top` or `https://www.scaletag.top`. Rejects HTTP, non-443 ports, subdomains, IP literals, userinfo, query strings, fragments, and arbitrary base URLs. No bypass flags or environment overrides exist.
- **Hardened `curl` invocation**:
  - Direct `exec.CommandContext("curl", args...)` (never invoked via a shell).
  - `-q` is always `argv[1]` (disabling `.curlrc` / implicit config), and `CURL_HOME` is stripped from the child environment.
  - Certificate verification is always enabled with `--tlsv1.2` minimum (never `-k` / `--insecure` / `--proxy-insecure`).
  - Redirects are forbidden (`--proto =https`, `--proto-redir -all`, `--max-redirs 0`, never `-L`).
  - JSON request bodies (including ciphertext, `claim`, `session`, and `revoke` credentials) are always piped via stdin using `--data-binary @-`, never passed in command-line arguments.
  - Request timeouts (`--connect-timeout 15`, `--max-time 60`) and bounded response capture (`5 MiB`) are enforced.
- **Zero leakage & zero write on auth failure**:
  - Passwords, DEKs, plaintext, and attachment buffers are wiped in memory when no longer needed.
  - Errors and logs never print plaintext, titles, attachment names, passwords, URL fragments, session tokens, revoke codes, or raw response bodies.
  - Full AEAD authentication, decompression, bundle integrity, and attachment path-safety checks complete in memory **before** any plaintext is printed or any file is created on disk.
- **Attachment path-traversal & symlink defense**:
  - Rejects empty names, `.`, `..`, `/`, `\`, `:`, NUL, ASCII control chars, Unicode bidi overrides, Windows-illegal characters, trailing spaces/dots, oversized names, and cross-platform reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
  - Verifies target directory is not a symlink, confirms containment with both `filepath.Abs` and `filepath.Rel` (and canonical `filepath.EvalSymlinks`), rejects duplicate/case-colliding names and pre-existing files/symlinks before writing, and opens every new file atomically with `O_CREATE|O_EXCL|O_WRONLY` (`0600`).
