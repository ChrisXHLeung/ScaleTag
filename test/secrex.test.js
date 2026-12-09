import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
