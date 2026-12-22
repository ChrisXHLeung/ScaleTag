import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressBytes,
  decompressBytes,
  decryptSecret,
  decryptSecretBundle,
  deriveClaim,
  encryptSecret,
  encryptSecretBundle,
  MAX_CIPHERTEXT_BODY_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_TEXT_BYTES,
  MAX_TITLE_BYTES,
  MAX_TITLE_CHARS,
  MAX_UNCOMPRESSED_BUNDLE_BYTES,
  sanitizeFileName,
  sanitizeTitle,
} from "../public/secrex-crypto.js";
import { createApp } from "../src/app.js";
import { SecrexStore } from "../src/secrex-store.js";
import { PollStore } from "../src/store.js";

const token = size => randomBytes(size).toString("base64url");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-secrex-test-"));
  let now = Date.now(), app;
  const clock = () => now;
  const store = new PollStore(directory, { clock });
  await store.init();
  const secrex = new SecrexStore(directory, { clock });
  await secrex.init();
  const server = createServer((req, res) => app(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await secrex.close();
    await rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = createApp(store, { origin, secrex });
  function post(path, body, headers = {}) {
    return fetch(origin + "/api/secrex" + path, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }
  async function create(revoke) {
    const envelope = { id: token(16), claim: token(32), body: token(100),
      bodyNonce: token(12), wrapped: token(48), wrapNonce: token(12) };
    const verifier = revoke && createHash("sha256")
      .update(`scaletag:secrex:revoke:v1:${envelope.id}:${revoke}`)
      .digest("base64url");
    const response = await post("/", envelope, verifier ? { "X-Secrex-Revoke-Verifier": verifier } : {});
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: envelope.id,
      ...(verifier ? { revocable: true } : {}),
    });
    return envelope;
  }
  return { origin, post, create, advance: ms => { now += ms; }, secrex };
}

test("Secrex preview and wrong credential preserve the secret; one session wins and can end", async (t) => {
  const f = await fixture(t);
  const { id, claim, body } = await f.create();
  const saved = f.secrex.db.prepare("SELECT envelope, verifier FROM secrex_payload WHERE id=?").get(id);
  assert.match(saved.verifier, /^\$argon2id\$/);
  assert.ok(!JSON.stringify(saved).includes(claim));
  const route = "/" + id;
  const preview = await fetch(f.origin + "/secrex" + route);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("cache-control"), /no-store/);
  const qr = await fetch(f.origin + "/api/secrex" + route + "/qr.png");
  assert.equal(qr.headers.get("content-type"), "image/png");
  assert.equal((await f.post(route + "/claim", { claim: token(32), session: token(32) })).ok, false);
  const sessions = [token(32), token(32)];
  const attempts = await Promise.all(sessions.map(session => f.post(route + "/claim", { claim, session })));
  assert.equal(attempts.filter(r => r.ok).length, 1);
  const winner = attempts.findIndex(r => r.ok);
  assert.equal((await attempts[winner].json()).body, body);
  const session = sessions[winner];
  const retry = await f.post(route + "/claim", { claim, session });
  assert.equal(retry.ok, true);
  assert.equal((await retry.json()).body, body);
  assert.equal((await f.post(route + "/end", { session: sessions[1 - winner] })).ok, false);
  assert.equal((await f.post(route + "/end", { session })).status, 204);
  assert.equal((await f.post(route + "/claim", { claim, session })).ok, false);
  assert.equal(f.secrex.db.prepare("SELECT 1 FROM secrex_payload WHERE id=?").get(id), undefined);
  const history = f.secrex.db.prepare("SELECT state, created_at, finished_at FROM secrex_history WHERE id=?").get(id);
  assert.equal(history.state, "destroyed");
  assert.ok(history.finished_at >= history.created_at);
});

test("short unopened lifetimes limit both the link and any reading session", async (t) => {
  const f = await fixture(t);
  const { id, payload } = await encryptSecret("Temporary test message");
  const expectedExpiry = f.secrex.clock() + 15 * 60000;
  for (const expiresInMinutes of [0, 14, "15", 15.5, null, 10081]) {
    assert.equal((await f.post("/", { ...payload, expiresInMinutes })).status, 400);
  }
  const created = await f.post("/", { ...payload, expiresInMinutes: 15 });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).expiresAt, expectedExpiry);
  assert.equal(JSON.parse(f.secrex.db.prepare("SELECT envelope FROM secrex_payload WHERE id=?").get(id).envelope).expiresInMinutes, undefined);
  f.advance(14 * 60000);
  const session = token(32);
  const claim = { claim: payload.claim, session };
  const opened = await f.post(`/${id}/claim`, claim);
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).expiresAt, expectedExpiry);
  f.advance(60000);
  assert.equal((await f.post(`/${id}/claim`, claim)).status, 404);
  assert.equal(f.secrex.db.prepare("SELECT 1 FROM secrex_payload WHERE id=?").get(id), undefined);

  const unopened = await encryptSecret("Unread test message");
  assert.equal((await f.post("/", { ...unopened.payload, expiresInMinutes: 15 })).status, 201);
  f.advance(15 * 60000);
  assert.equal((await f.post(`/${unopened.id}/claim`, { claim: unopened.payload.claim, session: token(32) })).status, 404);
});

test("only the independent sender code revokes an unopened Secrex", async (t) => {
  const f = await fixture(t);
  const revoke = token(32);
  const { id, claim } = await f.create(revoke);
  const route = `/${id}`;
  const wrongCredential = await f.post(route + "/revoke", { revoke: claim });
  assert.equal(wrongCredential.status, 404);
  assert.deepEqual(await wrongCredential.json(), { error: "This secret cannot be revoked or the code is incorrect." });
  assert.equal((await f.post(route + "/revoke", { revoke })).status, 204);
  assert.equal((await f.post(route + "/revoke", { revoke })).status, 404);
  assert.equal((await f.post(route + "/claim", { claim, session: token(32) })).status, 404);
  assert.equal(f.secrex.db.prepare("SELECT 1 FROM secrex_payload WHERE id=?").get(id), undefined);
  assert.equal(f.secrex.db.prepare("SELECT 1 FROM secrex_revocation WHERE id=?").get(id), undefined);
  assert.equal(f.secrex.db.prepare("SELECT state FROM secrex_history WHERE id=?").get(id).state, "revoked");
  assert.equal(f.secrex.createdCount(0, Number.MAX_SAFE_INTEGER), 1);
});

test("Secrex claim and revoke compete across database connections, and legacy shares still open", async (t) => {
  const f = await fixture(t);
  const other = new SecrexStore(f.secrex.directory, { clock: f.secrex.clock });
  await other.init();
  t.after(() => other.close());
  const revoke = token(32);
  const sample = await f.create(revoke);
  const attempts = await Promise.allSettled([
    f.secrex.claim(sample.id, sample.claim, token(32)),
    Promise.resolve().then(() => other.revoke(sample.id, revoke)),
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);

  const reading = await f.create(revoke);
  await f.secrex.claim(reading.id, reading.claim, token(32));
  assert.equal((await f.post(`/${reading.id}/revoke`, { revoke })).status, 404);
  assert.equal(other.db.prepare("SELECT 1 FROM secrex_revocation WHERE id=?").get(reading.id), undefined);

  const legacy = await f.create();
  assert.equal((await f.post(`/${legacy.id}/revoke`, { revoke })).status, 404);
  assert.equal((await f.post(`/${legacy.id}/claim`, { claim: legacy.claim, session: token(32) })).status, 200);

  const expiring = await f.create(revoke);
  f.advance(7 * 24 * 60 * 60 * 1000);
  other.sweep();
  assert.equal((await f.post(`/${expiring.id}/revoke`, { revoke })).status, 404);
  assert.equal(other.db.prepare("SELECT 1 FROM secrex_revocation WHERE id=?").get(expiring.id), undefined);
});

test("Secrex rejects late claims, including sessions with a valid token", async (t) => {
  const f = await fixture(t);
  const { id, claim } = await f.create();
  const session = token(32);
  assert.equal((await f.post(`/${id}/claim`, { claim, session })).ok, true);
  f.advance(5 * 60 * 1000);
  assert.equal((await f.post(`/${id}/claim`, { claim, session })).ok, false);
  const pending = await f.create();
  f.advance(24 * 60 * 60 * 1000);
  await f.secrex.sweep();
  assert.notEqual(f.secrex.db.prepare("SELECT 1 FROM secrex_payload WHERE id=?").get(pending.id), undefined);
  f.advance(6 * 24 * 60 * 60 * 1000);
  await f.secrex.sweep();
  assert.equal((await f.post(`/${pending.id}/claim`, { claim: pending.claim, session })).ok, false);
});

test("browser crypto authenticates ciphertext, wrapped key and record context", async () => {
  const message = "Synthetic Secrex sample";
  const { id, password, payload } = await encryptSecret(message);
  assert.equal(await deriveClaim(id, password), payload.claim);
  assert.equal(await decryptSecret({ ...payload, password }), message);
  await assert.rejects(decryptSecret({ ...payload, password: token(32) }));
  await assert.rejects(decryptSecret({ ...payload, id: token(16), password }));
  await assert.rejects(decryptSecret({ ...payload, bodyNonce: token(12), password }));
  await assert.rejects(decryptSecret({ ...payload, wrapped: token(48), password }));
});

test("sanitizeFileName strips path separators, control/bidi chars, caps length, and falls back safely", () => {
  assert.equal(sanitizeFileName("  report\\2026/final\u202e.pdf\x00\x1f\x7f  "), "report2026final.pdf");
  assert.equal(sanitizeFileName(""), "secret-file");
  assert.equal(sanitizeFileName("."), "secret-file");
  assert.equal(sanitizeFileName(".."), "secret-file");
  assert.equal(sanitizeFileName("/..\\"), "secret-file");
  assert.equal(sanitizeFileName("\u2066..\u2069"), "secret-file");

  const longAscii = "a".repeat(220);
  const sanitizedAscii = sanitizeFileName(longAscii);
  assert.equal(sanitizedAscii.length, 180);
  assert.ok(Buffer.byteLength(sanitizedAscii, "utf8") <= 255);

  const longEmoji = "🔐".repeat(80);
  const sanitizedEmoji = sanitizeFileName(longEmoji);
  assert.ok(sanitizedEmoji.length <= 180);
  assert.ok(Buffer.byteLength(sanitizedEmoji, "utf8") <= 255);
  assert.equal(Buffer.from(sanitizedEmoji, "utf8").toString("utf8"), sanitizedEmoji);
});

test("sanitizeTitle strips control/bidi chars, trims, and caps length UTF-8 safely", () => {
  assert.equal(sanitizeTitle(null), "");
  assert.equal(sanitizeTitle(123), "");
  assert.equal(
    sanitizeTitle("  Deploy\u202e Key / Prod\x00\x1f\x7f\u2066\u2069  "),
    "Deploy Key / Prod",
  );

  const longAscii = "t".repeat(MAX_TITLE_CHARS + 30);
  const sanitizedAscii = sanitizeTitle(longAscii);
  assert.equal(sanitizedAscii.length, MAX_TITLE_CHARS);
  assert.ok(Buffer.byteLength(sanitizedAscii, "utf8") <= MAX_TITLE_BYTES);

  const longEmoji = "🔐".repeat(80);
  const sanitizedEmoji = sanitizeTitle(longEmoji);
  assert.ok(sanitizedEmoji.length <= MAX_TITLE_CHARS);
  assert.ok(Buffer.byteLength(sanitizedEmoji, "utf8") <= MAX_TITLE_BYTES);
  assert.equal(Buffer.from(sanitizedEmoji, "utf8").toString("utf8"), sanitizedEmoji);
});

test("encryptSecretBundle compresses compressible files and decryptSecretBundle round-trips v2 title, text, and files", async () => {
  const repeated = Buffer.from("ScaleTag Secrex compressible payload line 1234567890.\n".repeat(4000), "utf8");
  const bytes = new Uint8Array(repeated);
  const title = "  Quarterly \u202eSummary\x00  ";
  const note = "Quarterly summary attached.";
  const encrypted = await encryptSecretBundle({
    title,
    text: note,
    files: [{ name: "dir/summary\u202e.txt", type: "text/plain", bytes }],
  });

  assert.ok(encrypted.stats.compressedBytes < encrypted.stats.originalBytes);
  assert.ok(encrypted.stats.compressedBytes < 4096);

  const decrypted = await decryptSecretBundle({
    ...encrypted.payload,
    password: encrypted.password,
  });
  assert.equal(decrypted.compressed, true);
  assert.equal(decrypted.title, "Quarterly Summary");
  assert.equal(decrypted.text, note);
  assert.equal(decrypted.files.length, 1);
  assert.equal(decrypted.file, decrypted.files[0]);
  assert.equal(decrypted.file.name, "dirsummary.txt");
  assert.equal(decrypted.file.type, "text/plain");
  assert.equal(decrypted.file.size, bytes.byteLength);
  assert.deepEqual(decrypted.file.bytes, bytes);

  // Tamper rejection on ciphertext, nonce, wrapped, id, and password.
  const tamperedBody = Buffer.from(encrypted.payload.body, "base64url");
  tamperedBody[0] ^= 0xff;
  await assert.rejects(
    decryptSecretBundle({
      ...encrypted.payload,
      body: tamperedBody.toString("base64url"),
      password: encrypted.password,
    }),
  );
  await assert.rejects(
    decryptSecretBundle({ ...encrypted.payload, password: token(32) }),
  );
  await assert.rejects(
    decryptSecretBundle({ ...encrypted.payload, id: token(16), password: encrypted.password }),
  );
  await assert.rejects(
    decryptSecretBundle({ ...encrypted.payload, bodyNonce: token(12), password: encrypted.password }),
  );
  await assert.rejects(
    decryptSecretBundle({ ...encrypted.payload, wrapped: token(48), password: encrypted.password }),
  );
});

test("v2 bundle with title, text, and 3 x 1 MiB incompressible binary files round-trips through HTTP POST/claim with zero leak in SQLite", async (t) => {
  const f = await fixture(t);
  const rawFiles = [
    { name: "first-1mib-archive.bin", type: "application/octet-stream", bytes: new Uint8Array(randomBytes(MAX_FILE_BYTES)) },
    { name: "dir/second\u202e-1mib.dat", type: "application/x-binary", bytes: new Uint8Array(randomBytes(MAX_FILE_BYTES)) },
    { name: "third-1mib.key", type: "application/octet-stream", bytes: new Uint8Array(randomBytes(MAX_FILE_BYTES)) },
  ];
  const secretTitle = "UNIQUE_TITLE_SENTINEL_NEVER_STORED";
  const secretNote = "UNIQUE_PLAINTEXT_SENTINEL_NEVER_STORED";
  const encrypted = await encryptSecretBundle({
    title: secretTitle,
    text: secretNote,
    files: rawFiles,
  });

  const created = await f.post("/", encrypted.payload);
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { id: encrypted.id });

  // Verify zero plaintext, title, filename, or claim stored in secrex.sqlite.
  const row = f.secrex.db.prepare("SELECT envelope, verifier FROM secrex_payload WHERE id=?").get(encrypted.id);
  const serializedRow = JSON.stringify(row);
  assert.ok(!serializedRow.includes(secretTitle));
  assert.ok(!serializedRow.includes(secretNote));
  for (const item of rawFiles) {
    assert.ok(!serializedRow.includes(item.name));
  }
  assert.ok(!serializedRow.includes("first-1mib-archive.bin"));
  assert.ok(!serializedRow.includes("third-1mib.key"));
  assert.ok(!serializedRow.includes(encrypted.payload.claim));
  assert.ok(!serializedRow.includes(encrypted.password));

  const session = token(32);
  const claimed = await f.post(`/${encrypted.id}/claim`, {
    claim: encrypted.payload.claim,
    session,
  });
  assert.equal(claimed.status, 200);
  const claimedPayload = await claimed.json();

  const decrypted = await decryptSecretBundle({
    id: encrypted.id,
    password: encrypted.password,
    body: claimedPayload.body,
    bodyNonce: claimedPayload.bodyNonce,
    wrapped: claimedPayload.wrapped,
    wrapNonce: claimedPayload.wrapNonce,
  });
  assert.equal(decrypted.compressed, true);
  assert.equal(decrypted.title, secretTitle);
  assert.equal(decrypted.text, secretNote);
  assert.equal(decrypted.files.length, MAX_FILES);
  assert.equal(decrypted.file, decrypted.files[0]);
  assert.equal(decrypted.files[0].name, "first-1mib-archive.bin");
  assert.equal(decrypted.files[1].name, "dirsecond-1mib.dat");
  assert.equal(decrypted.files[2].name, "third-1mib.key");
  for (let i = 0; i < MAX_FILES; i++) {
    assert.equal(decrypted.files[i].size, MAX_FILE_BYTES);
    assert.deepEqual(decrypted.files[i].bytes, rawFiles[i].bytes);
  }
  // Ensure each file owns an independent ArrayBuffer.
  assert.notEqual(decrypted.files[0].bytes.buffer, decrypted.files[1].bytes.buffer);
  assert.notEqual(decrypted.files[1].bytes.buffer, decrypted.files[2].bytes.buffer);
});

test("encryptSecretBundle and HTTP API reject oversized titles, title-only, >3 files, >1 MiB files, oversized bodies, and non-create 24kb routes", async (t) => {
  const f = await fixture(t);

  await assert.rejects(
    encryptSecretBundle({
      title: "a".repeat(MAX_TITLE_CHARS + 1),
      text: "Valid body",
    }),
    /Title exceeds the maximum allowed length\./,
  );
  await assert.rejects(
    encryptSecretBundle({
      title: "🔐".repeat(61),
      text: "Valid body",
    }),
    /Title exceeds the maximum allowed length\./,
  );
  await assert.rejects(
    encryptSecretBundle({
      title: "Title without text or files",
      text: "   ",
      files: [],
    }),
    /Enter text or attach a file to share\./,
  );

  const tooManyFiles = Array.from({ length: MAX_FILES + 1 }, (_, i) => ({
    name: `file-${i}.bin`,
    type: "application/octet-stream",
    bytes: new Uint8Array([i]),
  }));
  await assert.rejects(
    encryptSecretBundle({ text: "", files: tooManyFiles }),
    /You can attach up to 3 files\./,
  );

  const tooLargeFile = new Uint8Array(MAX_FILE_BYTES + 1);
  await assert.rejects(
    encryptSecretBundle({
      text: "",
      files: [{ name: "too-big.bin", type: "application/octet-stream", bytes: tooLargeFile }],
    }),
    /Each file must be 1 MiB or smaller\./,
  );
  await assert.rejects(
    encryptSecretBundle({
      text: "",
      file: { name: "too-big.bin", type: "application/octet-stream", bytes: tooLargeFile },
    }),
    /Each file must be 1 MiB or smaller\./,
  );
  await assert.rejects(
    encryptSecretBundle({
      text: "both",
      files: [],
      file: { name: "a.bin", type: "application/octet-stream", bytes: new Uint8Array([1]) },
    }),
    /Invalid file payload\./,
  );

  const tooLongText = "x".repeat(MAX_TEXT_BYTES + 1);
  await assert.rejects(encryptSecretBundle({ text: tooLongText }));
  await assert.rejects(encryptSecretBundle({ text: "   ", file: null }));

  // Decoded body > 3,300,000 bytes must be rejected with 400 by /api/secrex validation.
  const oversizedEnvelope = {
    id: token(16),
    claim: token(32),
    body: Buffer.alloc(MAX_CIPHERTEXT_BODY_BYTES + 1, 0x41).toString("base64url"),
    bodyNonce: token(12),
    wrapped: token(48),
    wrapNonce: token(12),
  };
  const bodyTooBigRes = await f.post("/", oversizedEnvelope);
  assert.equal(bodyTooBigRes.status, 400);

  // Raw HTTP JSON > 4,600,000 bytes must be rejected with 413 on POST /api/secrex/.
  const httpTooBig = await fetch(f.origin + "/api/secrex/", {
    method: "POST",
    headers: { Origin: f.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ pad: "a".repeat(4600100) }),
  });
  assert.equal(httpTooBig.status, 413);

  // /claim, /end, /revoke must remain strictly capped at 24kb (413).
  const routeId = token(16);
  for (const suffix of ["/claim", "/end", "/revoke"]) {
    const res = await f.post(`/${routeId}${suffix}`, { pad: "a".repeat(30000) });
    assert.equal(res.status, 413);
  }
});

async function encryptRawBundlePlaintext(plaintextBytes) {
  const subtle = globalThis.crypto.subtle;
  const idBytes = randomBytes(16);
  const passwordBytes = randomBytes(32);
  const dekBytes = randomBytes(32);
  const bodyNonceBytes = randomBytes(12);
  const wrapNonceBytes = randomBytes(12);
  const id = Buffer.from(idBytes).toString("base64url");
  const password = Buffer.from(passwordBytes).toString("base64url");

  const encodeAad = (purpose) => {
    const parts = [Buffer.from("secrex-v1"), Buffer.from(id), Buffer.from(purpose)];
    const out = Buffer.alloc(parts.reduce((acc, p) => acc + 4 + p.length, 0));
    let off = 0;
    for (const p of parts) {
      out.writeUInt32BE(p.length, off);
      off += 4;
      p.copy(out, off);
      off += p.length;
    }
    return out;
  };

  const baseKey = await subtle.importKey("raw", passwordBytes, "HKDF", false, ["deriveKey"]);
  const wrapKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: idBytes, info: Buffer.from("secrex-v1-wrap") },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const dekKey = await subtle.importKey("raw", dekBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const bodyBuffer = await subtle.encrypt(
    { name: "AES-GCM", iv: bodyNonceBytes, additionalData: encodeAad("body") },
    dekKey,
    plaintextBytes,
  );
  const wrappedBuffer = await subtle.encrypt(
    { name: "AES-GCM", iv: wrapNonceBytes, additionalData: encodeAad("wrap") },
    wrapKey,
    dekBytes,
  );

  return {
    id,
    password,
    body: Buffer.from(bodyBuffer).toString("base64url"),
    bodyNonce: Buffer.from(bodyNonceBytes).toString("base64url"),
    wrapped: Buffer.from(wrappedBuffer).toString("base64url"),
    wrapNonce: Buffer.from(wrapNonceBytes).toString("base64url"),
  };
}

test("decryptSecretBundle remains backwards compatible with v1 single-file bundles and legacy encryptSecret", async () => {
  const legacyText = "Legacy UTF-8 secret with emoji 🔐 and\nnewlines.";
  const { password, payload } = await encryptSecret(legacyText);
  const decryptedLegacy = await decryptSecretBundle({ ...payload, password });
  assert.deepEqual(decryptedLegacy, {
    title: "",
    text: legacyText,
    files: [],
    file: null,
    compressed: false,
  });

  // Legacy v1 single-file bundle (version byte 0x01, header.v === 1).
  const v1FileBytes = Buffer.from([10, 20, 30, 40, 50]);
  const v1Header = Buffer.from(
    JSON.stringify({
      v: 1,
      text: "Legacy v1 bundle note",
      file: { name: "dir/v1-file.bin", type: "application/octet-stream", size: v1FileBytes.byteLength },
    }),
    "utf8",
  );
  const v1Len = Buffer.alloc(4);
  v1Len.writeUInt32BE(v1Header.byteLength, 0);
  const v1Gzip = gzipSync(Buffer.concat([v1Len, v1Header, v1FileBytes]));
  const v1Magic = Buffer.from([0x00, 0x53, 0x58, 0x46, 0x01, 0x01, 0xff, 0xfe]);
  const v1Payload = await encryptRawBundlePlaintext(Buffer.concat([v1Magic, v1Gzip]));
  const decryptedV1 = await decryptSecretBundle(v1Payload);
  assert.equal(decryptedV1.title, "");
  assert.equal(decryptedV1.text, "Legacy v1 bundle note");
  assert.equal(decryptedV1.compressed, true);
  assert.equal(decryptedV1.files.length, 1);
  assert.equal(decryptedV1.file, decryptedV1.files[0]);
  assert.equal(decryptedV1.file.name, "dirv1-file.bin");
  assert.equal(decryptedV1.file.type, "application/octet-stream");
  assert.equal(decryptedV1.file.size, v1FileBytes.byteLength);
  assert.deepEqual(decryptedV1.file.bytes, new Uint8Array(v1FileBytes));
});

test("decompressBytes and decryptSecretBundle reject v2 gzip bombs and malformed v2 headers", async () => {
  const bombUncompressed = Buffer.alloc(MAX_UNCOMPRESSED_BUNDLE_BYTES + 262144, 0x41);
  const bombGzip = new Uint8Array(gzipSync(bombUncompressed, { level: 9 }));
  assert.ok(bombGzip.byteLength < 10000);

  await assert.rejects(
    decompressBytes(bombGzip, MAX_UNCOMPRESSED_BUNDLE_BYTES),
    /exceeds size limit/i,
  );

  // Craft an authenticated v2 AES-256-GCM envelope whose plaintext is v2 magic header + bombGzip.
  const v2Magic = Buffer.from([0x00, 0x53, 0x58, 0x46, 0x02, 0x01, 0xff, 0xfe]);
  const bombPayload = await encryptRawBundlePlaintext(Buffer.concat([v2Magic, bombGzip]));
  await assert.rejects(
    decryptSecretBundle(bombPayload),
    /exceeds size limit/i,
  );

  // Craft a v2 bundle whose declared file size sum does not match trailing bytes.
  const badHeader = Buffer.from(
    JSON.stringify({
      v: 2,
      title: "Bad",
      text: "Mismatch",
      files: [{ name: "a.bin", type: "application/octet-stream", size: 5 }],
    }),
    "utf8",
  );
  const badLen = Buffer.alloc(4);
  badLen.writeUInt32BE(badHeader.byteLength, 0);
  const badGzip = gzipSync(Buffer.concat([badLen, badHeader, Buffer.from([1, 2, 3])]));
  const badSizePayload = await encryptRawBundlePlaintext(Buffer.concat([v2Magic, badGzip]));
  await assert.rejects(decryptSecretBundle(badSizePayload), /file metadata/i);

  // Also verify compressBytes + decompressBytes sanity round-trip.
  const sample = new Uint8Array(Buffer.from("compress/decompress sanity check"));
  assert.deepEqual(await decompressBytes(await compressBytes(sample), 1024), sample);
});

test("SecrexStore enforces maxTotalBytes cap, sweeps expired rows first, and returns 503 when full", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-secrex-cap-"));
  let now = 1_700_000_000_000;
  const store = new SecrexStore(directory, {
    clock: () => now,
    pendingMs: 60_000,
    maxTotalBytes: 900,
  });
  await store.init();
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const makeEnvelope = (bodyBytes = 350) => ({
    id: token(16),
    claim: token(32),
    body: token(bodyBytes),
    bodyNonce: token(12),
    wrapped: token(48),
    wrapNonce: token(12),
  });

  // First envelope (~600 bytes serialized) fits within 900 bytes.
  await store.create(makeEnvelope(350), undefined, 10_000);

  // Second envelope (~600 bytes) pushes total past 900 bytes while first is still live -> 503.
  await assert.rejects(
    store.create(makeEnvelope(350), undefined, 10_000),
    (err) => err.status === 503 && /capacity/i.test(err.message),
  );

  // Advance clock past first secret's 10s lifetime -> create() sweeps expired row and succeeds.
  now += 15_000;
  const second = makeEnvelope(350);
  await store.create(second, undefined, 60_000);
  assert.equal(store.db.prepare("SELECT count(*) AS count FROM secrex_payload").get().count, 1);
  assert.ok(store.db.prepare("SELECT 1 FROM secrex_payload WHERE id=?").get(second.id));
});

const CLI_INSTALLER_PATH = fileURLToPath(new URL("../src/secrex-install.sh", import.meta.url));
const CLI_RELEASE_TAG = "secrex-cli-8cffe90911de";
const PINNED_LINUX_X64_SHA256 = "5bae6764c9f53e615141ceebaa847ab3adfda8a700a5ea60aa1300306f396188";
const PINNED_DARWIN_ARM64_SHA256 = "cc05966fd3571287b483b5d7d7238dc01a44b3ea3d25420dd74f527d8826c31f";

function makeUstarTarGz(filename, contentBuffer) {
  const header = Buffer.alloc(512, 0);
  header.write(filename, 0, 100, "utf8");
  header.write("0000755\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${contentBuffer.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${Math.floor(1700000000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("user\0", 265, 32, "ascii");
  header.write("user\0", 297, 32, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const paddedSize = Math.ceil(contentBuffer.length / 512) * 512;
  const body = Buffer.alloc(paddedSize, 0);
  contentBuffer.copy(body, 0);
  const trailer = Buffer.alloc(1024, 0);
  return gzipSync(Buffer.concat([header, body, trailer]));
}

function createCliInstallerHarness({
  os,
  arch,
  archiveBytes = Buffer.alloc(0),
  failDownload = false,
  digestMap = {},
  darwinMvCompat = false,
  oldContent = "OLD_SECREX_PLACEHOLDER_DO_NOT_EXECUTE\n",
}) {
  const root = mkdtempSync(join(tmpdir(), "scaletag-cli-install-"));
  const fakeHome = join(root, "home");
  const installDir = join(fakeHome, ".local", "bin");
  const targetPath = join(installDir, "secrex");
  const shimDir = join(root, "shims");
  const fixturePath = join(root, "mock-release.tar.gz");
  const logFile = join(root, "calls.jsonl");
  const tarLogFile = join(root, "tar-calls.log");

  mkdirSync(installDir, { recursive: true, mode: 0o755 });
  mkdirSync(shimDir, { recursive: true, mode: 0o755 });
  writeFileSync(targetPath, oldContent, { mode: 0o755 });
  writeFileSync(fixturePath, archiveBytes);
  writeFileSync(logFile, "");

  const writeShim = (name, source) => {
    const p = join(shimDir, name);
    writeFileSync(p, source, { mode: 0o755 });
    chmodSync(p, 0o755);
  };

  writeShim(
    "uname",
    `#!/usr/bin/env bash
case "\${1:-}" in
  -s) printf '%s\\n' ${JSON.stringify(os)} ;;
  -m) printf '%s\\n' ${JSON.stringify(arch)} ;;
  *) printf 'unexpected uname args: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
  );

  const curlHelper = join(shimDir, "_curl.mjs");
  writeFileSync(
    curlHelper,
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output");
const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
const url = args.at(-1) || "";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: "curl", url, outPath, args }) + "\\n");
if (${failDownload ? "true" : "false"}) {
  if (outPath) writeFileSync(outPath, "partial-download-bytes");
  process.exit(22);
}
if (!outPath) process.exit(2);
writeFileSync(outPath, readFileSync(${JSON.stringify(fixturePath)}));
process.exit(0);
`,
  );
  writeShim("curl", `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(curlHelper)} "$@"\n`);

  const checksumHelper = join(shimDir, "_checksum.mjs");
  writeFileSync(
    checksumHelper,
    `import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
const [tool, ...args] = process.argv.slice(2);
if (tool === "shasum" && (args[0] !== "-a" || args[1] !== "256")) {
  process.stderr.write("unexpected shasum args\\n");
  process.exit(2);
}
const bytes = readFileSync(0);
const realDigest = createHash("sha256").update(bytes).digest("hex");
const digestMap = ${JSON.stringify(digestMap)};
const mapped = Object.hasOwn(digestMap, realDigest) ? digestMap[realDigest] : realDigest;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: tool, args, realDigest, mapped, bytes: bytes.length }) + "\\n");
process.stdout.write(\`\${mapped}  -\\n\`);
`,
  );
  writeShim(
    "sha256sum",
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(checksumHelper)} sha256sum "$@"\n`,
  );
  writeShim(
    "shasum",
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(checksumHelper)} shasum "$@"\n`,
  );

  writeShim(
    "tar",
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(tarLogFile)}
PATH="/usr/bin:/bin" exec tar "$@"
`,
  );

  if (darwinMvCompat) {
    const mvHelper = join(shimDir, "_mv.mjs");
    writeFileSync(
      mvHelper,
      `import { appendFileSync, renameSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: "mv", args }) + "\\n");
if (args.length !== 4 || args[0] !== "-fh" || args[1] !== "--") {
  process.stderr.write(\`unexpected darwin mv args: \${args.join(" ")}\\n\`);
  process.exit(2);
}
renameSync(args[2], args[3]);
`,
    );
    writeShim("mv", `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mvHelper)} "$@"\n`);
  }

  const testPath = `${shimDir}:/usr/bin:/bin`;
  assert.equal(`:${testPath}:`.includes(`:${installDir}:`), false);

  const runInstaller = (scriptInput, bashArgs = []) =>
    spawnSync("bash", bashArgs, {
      input: scriptInput,
      encoding: "utf8",
      env: { HOME: fakeHome, PATH: testPath, LC_ALL: "C" },
      timeout: 15000,
    });

  const readCalls = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  const readTarCalls = () =>
    existsSync(tarLogFile)
      ? readFileSync(tarLogFile, "utf8").trim().split("\n").filter(Boolean)
      : [];

  const cleanup = () => {
    try {
      chmodSync(installDir, 0o755);
    } catch {
      // ignore
    }
    rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    fakeHome,
    installDir,
    targetPath,
    oldContent,
    runInstaller,
    readCalls,
    readTarCalls,
    cleanup,
  };
}

test("GET /cli/install serves the UTF-8 plain-text Bash installer instead of SPA HTML", async (t) => {
  const f = await fixture(t);
  const response = await fetch(f.origin + "/cli/install");
  assert.equal(response.status, 200);
  const contentType = response.headers.get("content-type") ?? "";
  assert.match(contentType, /\btext\/plain\b/i);
  assert.match(contentType, /\bcharset=utf-8\b/i);
  const body = await response.text();
  const firstLine = body.split(/\r?\n/, 1)[0];
  assert.match(firstLine, /^#!\/usr\/bin\/env bash$/);
  assert.doesNotMatch(body, /<!doctype html|<html\b|<head\b|<body\b/i);
  assert.equal(body, await readFile(CLI_INSTALLER_PATH, "utf8"));
  t.diagnostic(
    `cli_install_http env=isolated_ci_no_network_no_cli_exec route=GET_/cli/install status=${response.status} content_type="${contentType}" first_line="${firstLine}" is_bash=true is_spa_html=false`,
  );
});

test("Secrex CLI installer verifies pinned HTTPS assets, checksums, atomic replacement, cleanup, and failure safety in isolated CI fixtures", (t) => {
  const scriptSource = readFileSync(CLI_INSTALLER_PATH, "utf8");
  const fullSyntax = spawnSync("bash", ["-n", CLI_INSTALLER_PATH], { encoding: "utf8" });
  assert.equal(fullSyntax.status, 0, fullSyntax.stderr);

  // Confirm the installer pins distinct release digests for Linux x64 and macOS arm64.
  assert.notEqual(PINNED_LINUX_X64_SHA256, PINNED_DARWIN_ARM64_SHA256);
  assert.ok(scriptSource.includes(`release=${CLI_RELEASE_TAG}`));
  assert.ok(scriptSource.includes(`expected=${PINNED_LINUX_X64_SHA256}`));
  assert.ok(scriptSource.includes(`expected=${PINNED_DARWIN_ARM64_SHA256}`));

  const linuxPlaceholder = "MOCK_SECREX_PLACEHOLDER_LINUX_X64_DO_NOT_EXECUTE\n";
  const darwinPlaceholder = "MOCK_SECREX_PLACEHOLDER_DARWIN_ARM64_DO_NOT_EXECUTE\n";
  const linuxArchive = makeUstarTarGz("secrex", Buffer.from(linuxPlaceholder, "utf8"));
  const darwinArchive = makeUstarTarGz("secrex", Buffer.from(darwinPlaceholder, "utf8"));
  const linuxArchiveSha = createHash("sha256").update(linuxArchive).digest("hex");
  const darwinArchiveSha = createHash("sha256").update(darwinArchive).digest("hex");

  const logCase = (name, expectedExit, actualExit, cleanupState, oldFileState, targetState, extra = "") => {
    t.diagnostic(
      `case=${name} expected_exit=${expectedExit} actual_exit=${actualExit} cleanup=${cleanupState} old_file=${oldFileState} target_state=${targetState}${extra ? " " + extra : ""} env=isolated_ci_no_network_no_cli_exec`,
    );
  };

  // 1. Linux x64 happy path (isolated HOME, pinned HTTPS URL + SHA256, atomic replace, PATH hint, zero binary execution).
  {
    const h = createCliInstallerHarness({
      os: "Linux",
      arch: "x86_64",
      archiveBytes: linuxArchive,
      digestMap: { [linuxArchiveSha]: PINNED_LINUX_X64_SHA256 },
    });
    try {
      const res = h.runInstaller(scriptSource);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes(`Installed Secrex at ${h.targetPath}`));
      assert.ok(res.stdout.includes(`Add ${h.installDir} to PATH before running secrex.`));
      assert.equal(readFileSync(h.targetPath, "utf8"), linuxPlaceholder);
      assert.equal(statSync(h.targetPath).mode & 0o777, 0o755);
      const entries = readdirSync(h.installDir);
      assert.deepEqual(entries, ["secrex"]);
      const calls = h.readCalls();
      const curlCall = calls.find((c) => c.cmd === "curl");
      assert.ok(curlCall);
      const expectedUrl = `https://github.com/ChrisXHLeung/ScaleTag/releases/download/${CLI_RELEASE_TAG}/${CLI_RELEASE_TAG}-linux-amd64.tar.gz`;
      const expectedDigestUsed = calls.some((c) => c.cmd === "sha256sum" && c.mapped === PINNED_LINUX_X64_SHA256);
      t.diagnostic(JSON.stringify({ case: "linux_x64_pins", url_expected: expectedUrl, url_actual: curlCall.url === expectedUrl ? expectedUrl : "[redacted]", sha256_expected: PINNED_LINUX_X64_SHA256, sha256_actual_fixture_mapped: expectedDigestUsed ? PINNED_LINUX_X64_SHA256 : "[redacted]", release_source: "https://github.com/ChrisXHLeung/ScaleTag/releases/tag/secrex-cli-8cffe90911de", sums_source: "https://github.com/ChrisXHLeung/ScaleTag/releases/download/secrex-cli-8cffe90911de/SHA256SUMS.txt", env: "isolated_ci_no_network_no_cli_exec" }));
      assert.equal(
        curlCall.url,
        expectedUrl,
      );
      assert.equal(curlCall.args[curlCall.args.indexOf("--proto") + 1], "=https");
      assert.equal(curlCall.args[curlCall.args.indexOf("--proto-redir") + 1], "=https");
      assert.ok(calls.some((c) => c.cmd === "sha256sum" && c.mapped === PINNED_LINUX_X64_SHA256));
      assert.equal(h.readTarCalls().length, 1);
      logCase("linux_x64_install", 0, res.status, "clean", "replaced", "installed_0755", "path_hint=true");
    } finally {
      h.cleanup();
    }
  }

  // 2. macOS arm64 happy path (isolated HOME, pinned HTTPS URL + distinct SHA256, BSD mv -fh atomic replace, PATH hint).
  {
    const h = createCliInstallerHarness({
      os: "Darwin",
      arch: "arm64",
      archiveBytes: darwinArchive,
      digestMap: { [darwinArchiveSha]: PINNED_DARWIN_ARM64_SHA256 },
      darwinMvCompat: true,
    });
    try {
      const res = h.runInstaller(scriptSource);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes(`Installed Secrex at ${h.targetPath}`));
      assert.ok(res.stdout.includes(`Add ${h.installDir} to PATH before running secrex.`));
      assert.equal(readFileSync(h.targetPath, "utf8"), darwinPlaceholder);
      assert.equal(statSync(h.targetPath).mode & 0o777, 0o755);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      const calls = h.readCalls();
      const curlCall = calls.find((c) => c.cmd === "curl");
      assert.ok(curlCall);
      const expectedUrl = `https://github.com/ChrisXHLeung/ScaleTag/releases/download/${CLI_RELEASE_TAG}/${CLI_RELEASE_TAG}-darwin-arm64.tar.gz`;
      const expectedDigestUsed = calls.some((c) => c.cmd === "shasum" && c.mapped === PINNED_DARWIN_ARM64_SHA256);
      t.diagnostic(JSON.stringify({ case: "darwin_arm64_pins", url_expected: expectedUrl, url_actual: curlCall.url === expectedUrl ? expectedUrl : "[redacted]", sha256_expected: PINNED_DARWIN_ARM64_SHA256, sha256_actual_fixture_mapped: expectedDigestUsed ? PINNED_DARWIN_ARM64_SHA256 : "[redacted]", release_source: "https://github.com/ChrisXHLeung/ScaleTag/releases/tag/secrex-cli-8cffe90911de", sums_source: "https://github.com/ChrisXHLeung/ScaleTag/releases/download/secrex-cli-8cffe90911de/SHA256SUMS.txt", env: "isolated_ci_no_network_no_cli_exec" }));
      assert.equal(
        curlCall.url,
        expectedUrl,
      );
      const httpsOnly = curlCall.args[curlCall.args.indexOf("--proto") + 1] === "=https" &&
        curlCall.args[curlCall.args.indexOf("--proto-redir") + 1] === "=https";
      t.diagnostic(`case=darwin_arm64_https expected=https_only actual=${httpsOnly ? "https_only" : "mismatch"} values=redacted env=isolated_ci_no_network_no_cli_exec`);
      assert.equal(httpsOnly, true, "Darwin download and redirects must require HTTPS");
      assert.ok(calls.some((c) => c.cmd === "shasum" && c.mapped === PINNED_DARWIN_ARM64_SHA256));
      assert.ok(calls.some((c) => c.cmd === "mv" && c.args[0] === "-fh"));
      assert.equal(h.readTarCalls().length, 1);
      logCase("darwin_arm64_install", 0, res.status, "clean", "replaced", "installed_0755", "path_hint=true");
    } finally {
      h.cleanup();
    }
  }

  // 3. Unsupported platform -> non-zero exit, clean directory, old file preserved, zero download.
  {
    const h = createCliInstallerHarness({ os: "FreeBSD", arch: "i386" });
    try {
      const res = h.runInstaller(scriptSource);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /unsupported platform \(FreeBSD i386\)/);
      assert.equal(h.readCalls().length, 0);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
      logCase("unsupported_platform", "nonzero", res.status, "clean", "preserved", "preserved_old");
    } finally {
      h.cleanup();
    }
  }

  // 4. Download failure -> non-zero exit, temp archive cleaned, old file preserved.
  {
    const h = createCliInstallerHarness({ os: "Linux", arch: "x86_64", failDownload: true });
    try {
      const res = h.runInstaller(scriptSource);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /could not download the release archive/);
      assert.equal(h.readTarCalls().length, 0);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
      logCase("download_failure", "nonzero", res.status, "clean", "preserved", "preserved_old");
    } finally {
      h.cleanup();
    }
  }

  // 5. SHA-256 mismatch -> non-zero exit, archive never extracted, temp archive cleaned, old file preserved.
  {
    const tamperedArchive = makeUstarTarGz("secrex", Buffer.from("TAMPERED_PAYLOAD_DO_NOT_EXECUTE\n", "utf8"));
    const h = createCliInstallerHarness({
      os: "Linux",
      arch: "x86_64",
      archiveBytes: tamperedArchive,
      digestMap: {},
    });
    try {
      const res = h.runInstaller(scriptSource);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /SHA-256 mismatch/);
      assert.equal(h.readTarCalls().length, 0);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
      logCase("checksum_mismatch", "nonzero", res.status, "clean", "preserved", "preserved_old", "tar_called=0");
    } finally {
      h.cleanup();
    }
  }

  // 6. Extraction failure (corrupt archive passing checksum gate) -> non-zero exit, temp files cleaned, old file preserved.
  {
    const corruptArchive = Buffer.from("NOT_A_VALID_GZIP_TAR_ARCHIVE\n", "utf8");
    const corruptSha = createHash("sha256").update(corruptArchive).digest("hex");
    const h = createCliInstallerHarness({
      os: "Linux",
      arch: "x86_64",
      archiveBytes: corruptArchive,
      digestMap: { [corruptSha]: PINNED_LINUX_X64_SHA256 },
    });
    try {
      const res = h.runInstaller(scriptSource);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /could not extract the executable/);
      assert.equal(h.readTarCalls().length, 1);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
      logCase("extract_failure", "nonzero", res.status, "clean", "preserved", "preserved_old");
    } finally {
      h.cleanup();
    }
  }

  // 7. Permission failure (read-only target directory 0555 under non-root CI runner) -> non-zero exit, clean, old file preserved.
  {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    const h = createCliInstallerHarness({
      os: "Linux",
      arch: "x86_64",
      archiveBytes: linuxArchive,
      digestMap: { [linuxArchiveSha]: PINNED_LINUX_X64_SHA256 },
    });
    try {
      chmodSync(h.installDir, 0o555);
      const res = h.runInstaller(scriptSource);
      if (uid === 0) {
        logCase("permission_failure", "skipped_root", res.status, "clean", "root_bypass", "uid_0", `uid=${uid}`);
      } else {
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, /could not create the temporary archive|could not stage|could not replace/i);
        assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
        assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
        logCase("permission_failure", "nonzero", res.status, "clean", "preserved", "preserved_old", `uid=${uid} dir_mode=0555`);
      }
    } finally {
      h.cleanup();
    }
  }

  // 8. Truncated script (missing closing subshell ')') -> bash -n fails, execution does not run curl/install, old file preserved.
  {
    const closingParen = scriptSource.lastIndexOf(")");
    assert.ok(closingParen > 0);
    const truncatedSource = scriptSource.slice(0, closingParen);
    const h = createCliInstallerHarness({
      os: "Linux",
      arch: "x86_64",
      archiveBytes: linuxArchive,
      digestMap: { [linuxArchiveSha]: PINNED_LINUX_X64_SHA256 },
    });
    try {
      const syntaxCheck = h.runInstaller(truncatedSource, ["-n"]);
      assert.notEqual(syntaxCheck.status, 0);
      const execResult = h.runInstaller(truncatedSource);
      assert.notEqual(execResult.status, 0);
      assert.equal(h.readCalls().length, 0);
      assert.equal(h.readTarCalls().length, 0);
      assert.deepEqual(readdirSync(h.installDir), ["secrex"]);
      assert.equal(readFileSync(h.targetPath, "utf8"), h.oldContent);
      logCase(
        "truncated_script",
        "nonzero",
        execResult.status,
        "clean",
        "preserved",
        "preserved_old",
        `bash_n_exit=${syntaxCheck.status} curl_called=0`,
      );
    } finally {
      h.cleanup();
    }
  }
});
