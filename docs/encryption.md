# Database and backup encryption

Production deployments require the GitHub Actions repository secret
`SCALETAG_ENCRYPTION_KEY`: exactly 64 hexadecimal characters, generated with
`openssl rand -hex 32`. Keep a recovery copy outside GitHub. Changing this
secret intentionally wipes existing host data and stale backups for a clean
re-initialization (data is not migrated across keys).

The application uses the SQLCipher cipher in SQLite3MultipleCiphers, through the
pinned `better-sqlite3-multiple-ciphers` driver, with `PRAGMA secure_delete=ON`.
This encrypts database pages, including schema and document contents, using AES.
Page IVs, salts, and integrity metadata are managed by the database engine.
Backup exports use AES-256-GCM, with a new random 12-byte IV for every export
and an authentication tag.

## Deployment secret sync (`deploy.yml` + `deploy/deploy.sh`)

Both production jobs in `.github/workflows/deploy.yml` (`deploy` for CA
`ocihost` with default `PUBLIC_ORIGIN=https://scaletag.top`, and `deploy-jp` for
JP `ocijphost` with default `PUBLIC_ORIGIN=https://asia.scaletag.top`) require
`secrets.SCALETAG_ENCRYPTION_KEY`:

1. Before running `sudo`, the workflow validates that `SCALETAG_ENCRYPTION_KEY`
   is non-empty and matches `^[a-fA-F0-9]{64}$` (failing with `::error::`
   without ever printing the key).
2. The workflow creates a `0600` temp file under `umask 077` in
   `${RUNNER_TEMP:-/tmp}` with an unconditional `EXIT` trap cleanup, writes the
   key to it, and passes `--encryption-key-file "$KEY_FILE"` to
   `deploy/deploy.sh`. This avoids CLI argument (`ps`) exposure, works cleanly
   with root, `sudo -n`, and `sudo -S` (stdin remains free for `SUDO_PASS`), and
   does not depend on `sudoers env_keep`.
3. `deploy/deploy.sh` never generates a random local key. It validates the
   supplied 64-hex key, normalizes it to lowercase, and reconciles root-only
   (`0600`, `0:0`) `/etc/scaletag-fresh/scaletag.env`:
   - **Fresh host** (`/etc/scaletag-fresh/scaletag.env` missing): atomically
     creates `/etc/scaletag-fresh/scaletag.env` with `SCALETAG_ENCRYPTION_KEY`,
     `PUBLIC_ORIGIN`, `SCALETAG_PORT=3000`, `SCALETAG_UID=1000`, and
     `SCALETAG_GID=1000`, then bootstraps the HA stack.
   - **Existing host with matching key** (case-insensitive): leaves
     `/etc/scaletag-fresh/scaletag.env` and data untouched and runs the normal
     idempotent fast path or zero-downtime `app2 -> app1` rolling update (with
     pre-deployment backup if `scaletag-backup.service` is installed).
   - **Existing host with missing or different key**: pulls and tags the target
     image, wipes existing data via `docker compose down --volumes --remove-orphans`
     (removing containers and the `ha-data` named volume), clears the contents
     of any configured host bind-mount `SCALETAG_DATA_SOURCE` directory while
     preserving the directory itself, deletes stale backups in
     `/ScaleTag/backups` (`scaletag-data-*.aes.json`, `scaletag-data-*.tar.gz`,
     `scaletag-pre-encryption-*.aes.json`), atomically updates
     `SCALETAG_ENCRYPTION_KEY` in `/etc/scaletag-fresh/scaletag.env` (preserving
     `PUBLIC_ORIGIN` and all other variables), skips pre-deployment backup, and
     bootstraps a clean stack even when the target revision matches the previous
     revision.

No secret is placed in an image, committed file, command-line argument, or
stdout/stderr log. Systemd and Docker retain the runtime environment; Docker
administrators on the host can inspect it, as accepted for this deployment.

## Backups and restore

`deploy/backup-encrypted.py` (installed as `/usr/local/sbin/scaletag-backup`)
exports through a running application container, verifies decryption in that
container, and atomically publishes an encrypted `.aes.json` archive in
`/ScaleTag/backups`.

With the same key provided via environment, restore an encrypted JSON export to
a new staging database:

    node src/restore-encrypted-backup.js /private/staging/restored.sqlite < backup.aes.json

The target must not exist. Authentication happens before the database is created;
all records are restored in one transaction and integrity-checked. Verify the
result offline before swapping active data, with both serving instances stopped.
Never put keys in shell arguments or logs.

## Verification

Tests cover missing and invalid keys, production refusal of plaintext SQLite,
encrypted file contents, `PRAGMA secure_delete=ON`, shared transactional
writes, deployment pipeline secret sync and clean wipe on key rotation,
authenticated backups, and restore. Legacy plaintext tests remain available for
local development without a key.
