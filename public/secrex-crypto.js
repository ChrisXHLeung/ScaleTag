const PROTOCOL_VERSION = "secrex-v1";
const ID_BYTES = 16;
const PASSWORD_BYTES = 32;
const DEK_BYTES = 32;
const SESSION_BYTES = 32;
const CLAIM_BYTES = 32;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const MAX_TEXT_BYTES = 12000;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_CIPHERTEXT_BODY_BYTES = 1100000;
export const MAX_UNCOMPRESSED_BUNDLE_BYTES = MAX_FILE_BYTES + MAX_TEXT_BYTES + 4096;

const BUNDLE_MAGIC_HEADER = new Uint8Array([
  0x00,
  0x53,
  0x58,
  0x46,
  0x01,
  0x01,
  0xff,
  0xfe,
]);
const BUNDLE_VERSION = 0x01;
const BUNDLE_FLAG_GZIP = 0x01;
const MAX_FILENAME_CHARS = 180;
const MAX_FILENAME_BYTES = 255;
const FALLBACK_FILENAME = "secret-file";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const INFO_CLAIM = encoder.encode("secrex-v1-claim");
const INFO_WRAP = encoder.encode("secrex-v1-wrap");
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function requireSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "WebCrypto is unavailable in this browser context. Open Secrex over HTTPS or localhost.",
    );
  }
  return subtle;
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function wipe(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

export function encodeBase64Url(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("Expected Uint8Array.");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(value, expectedLength) {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) {
    throw new Error("Invalid base64url value.");
  }
  if (value.length % 4 === 1) {
    throw new Error("Invalid base64url length.");
  }
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (encodeBase64Url(bytes) !== value) {
    wipe(bytes);
    throw new Error("Non-canonical base64url value.");
  }
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    wipe(bytes);
    throw new Error("Unexpected base64url byte length.");
  }
  return bytes;
}

export function isValidId(id) {
  try {
    decodeBase64Url(id, ID_BYTES);
    return true;
  } catch {
    return false;
  }
}

export function isValidPassword(password) {
  try {
    const bytes = decodeBase64Url(password, PASSWORD_BYTES);
    wipe(bytes);
    return true;
  } catch {
    return false;
  }
}

export function generateSessionToken() {
  const bytes = randomBytes(SESSION_BYTES);
  try {
    return encodeBase64Url(bytes);
  } finally {
    wipe(bytes);
  }
}

export async function generateRevokeCredentials(id) {
  const bytes = randomBytes(PASSWORD_BYTES);
  try {
    const secret = encodeBase64Url(bytes);
    const input = encoder.encode(`scaletag:secrex:revoke:v1:${id}:${secret}`);
    try {
      const hash = await requireSubtle().digest("SHA-256", input);
      return { code: `${id}.${secret}`, verifier: encodeBase64Url(new Uint8Array(hash)) };
    } finally {
      wipe(input);
    }
  } finally {
    wipe(bytes);
  }
}

// Length-prefixed AAD uniquely binds protocol version, secret ID, and AES-GCM purpose.
function buildAad(id, purpose) {
  const parts = [
    encoder.encode(PROTOCOL_VERSION),
    encoder.encode(id),
    encoder.encode(purpose),
  ];
  let total = 0;
  for (const part of parts) total += 4 + part.length;
  const aad = new Uint8Array(total);
  const view = new DataView(aad.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    offset += 4;
    aad.set(part, offset);
    offset += part.length;
  }
  return aad;
}

async function importHkdfKey(subtle, passwordBytes) {
  return subtle.importKey("raw", passwordBytes, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
}

async function deriveClaimFromKey(subtle, baseKey, idBytes) {
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: idBytes, info: INFO_CLAIM },
    baseKey,
    CLAIM_BYTES * 8,
  );
  const claimBytes = new Uint8Array(bits);
  try {
    return encodeBase64Url(claimBytes);
  } finally {
    wipe(claimBytes);
  }
}

async function deriveWrapKey(subtle, baseKey, idBytes, usage) {
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: idBytes, info: INFO_WRAP },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export async function deriveClaim(id, password) {
  const subtle = requireSubtle();
  let passwordBytes;
  try {
    const idBytes = decodeBase64Url(id, ID_BYTES);
    passwordBytes = decodeBase64Url(password, PASSWORD_BYTES);
    const baseKey = await importHkdfKey(subtle, passwordBytes);
    return await deriveClaimFromKey(subtle, baseKey, idBytes);
  } finally {
    wipe(passwordBytes);
  }
}

function concatChunks(chunks, totalLength) {
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function sanitizeMimeType(type) {
  if (typeof type !== "string") return "";
  return type.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 255);
}

export function sanitizeFileName(name) {
  if (typeof name !== "string") return FALLBACK_FILENAME;
  const cleaned = name
    .replace(/[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  let out = "";
  let utf8Bytes = 0;
  for (const ch of cleaned) {
    const chBytes = encoder.encode(ch).byteLength;
    if (
      out.length + ch.length > MAX_FILENAME_CHARS ||
      utf8Bytes + chBytes > MAX_FILENAME_BYTES
    ) {
      break;
    }
    out += ch;
    utf8Bytes += chBytes;
  }
  out = out.trim();
  if (!out || out === "." || out === "..") {
    return FALLBACK_FILENAME;
  }
  return out;
}

async function runGzipStream(stream, bytes, maxOutputBytes = Infinity) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let aborted = false;
  const writeTask = (async () => {
    const chunkSize = 65536;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      if (aborted) return;
      await writer.write(bytes.subarray(offset, offset + chunkSize));
    }
    if (!aborted) await writer.close();
  })();
  writeTask.catch(() => {});

  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxOutputBytes) {
        aborted = true;
        wipe(value);
        const error = new Error("Decompressed Secrex bundle exceeds size limit.");
        await reader.cancel(error).catch(() => {});
        await writer.abort(error).catch(() => {});
        throw error;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    await writeTask;
    return concatChunks(chunks, total);
  } catch (error) {
    aborted = true;
    await reader.cancel(error).catch(() => {});
    await writer.abort(error).catch(() => {});
    throw error;
  } finally {
    for (const chunk of chunks) wipe(chunk);
  }
}

export async function compressBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("Expected Uint8Array.");
  }
  return runGzipStream(new CompressionStream("gzip"), bytes);
}

export async function decompressBytes(
  bytes,
  maxBytes = MAX_UNCOMPRESSED_BUNDLE_BYTES,
) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("Expected Uint8Array.");
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("Invalid maxBytes.");
  }
  return runGzipStream(new DecompressionStream("gzip"), bytes, maxBytes);
}

async function encryptPlaintextBytes(plaintextBytes) {
  const subtle = requireSubtle();
  const idBytes = randomBytes(ID_BYTES);
  const id = encodeBase64Url(idBytes);
  const passwordBytes = randomBytes(PASSWORD_BYTES);
  const dekBytes = randomBytes(DEK_BYTES);
  const bodyNonceBytes = randomBytes(NONCE_BYTES);
  const wrapNonceBytes = randomBytes(NONCE_BYTES);

  try {
    const password = encodeBase64Url(passwordBytes);
    const baseKey = await importHkdfKey(subtle, passwordBytes);
    const [claim, wrapKey, dekKey] = await Promise.all([
      deriveClaimFromKey(subtle, baseKey, idBytes),
      deriveWrapKey(subtle, baseKey, idBytes, "encrypt"),
      subtle.importKey("raw", dekBytes, { name: "AES-GCM" }, false, [
        "encrypt",
      ]),
    ]);

    const [bodyBuffer, wrappedBuffer] = await Promise.all([
      subtle.encrypt(
        {
          name: "AES-GCM",
          iv: bodyNonceBytes,
          additionalData: buildAad(id, "body"),
        },
        dekKey,
        plaintextBytes,
      ),
      subtle.encrypt(
        {
          name: "AES-GCM",
          iv: wrapNonceBytes,
          additionalData: buildAad(id, "wrap"),
        },
        wrapKey,
        dekBytes,
      ),
    ]);

    return {
      id,
      password,
      payload: {
        id,
        claim,
        body: encodeBase64Url(new Uint8Array(bodyBuffer)),
        bodyNonce: encodeBase64Url(bodyNonceBytes),
        wrapped: encodeBase64Url(new Uint8Array(wrappedBuffer)),
        wrapNonce: encodeBase64Url(wrapNonceBytes),
      },
    };
  } finally {
    wipe(passwordBytes);
    wipe(dekBytes);
  }
}

async function decryptPlaintextBytes({
  id,
  password,
  body,
  bodyNonce,
  wrapped,
  wrapNonce,
}) {
  const subtle = requireSubtle();
  let passwordBytes;
  let dekBytes;
  try {
    const idBytes = decodeBase64Url(id, ID_BYTES);
    passwordBytes = decodeBase64Url(password, PASSWORD_BYTES);
    const bodyNonceBytes = decodeBase64Url(bodyNonce, NONCE_BYTES);
    const wrapNonceBytes = decodeBase64Url(wrapNonce, NONCE_BYTES);
    const wrappedBytes = decodeBase64Url(wrapped, DEK_BYTES + GCM_TAG_BYTES);
    const bodyBytes = decodeBase64Url(body);
    if (bodyBytes.length <= GCM_TAG_BYTES) {
      throw new Error("Invalid encrypted secret payload.");
    }

    const baseKey = await importHkdfKey(subtle, passwordBytes);
    const wrapKey = await deriveWrapKey(subtle, baseKey, idBytes, "decrypt");
    const dekBuffer = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: wrapNonceBytes,
        additionalData: buildAad(id, "wrap"),
      },
      wrapKey,
      wrappedBytes,
    );
    dekBytes = new Uint8Array(dekBuffer);
    if (dekBytes.length !== DEK_BYTES) {
      throw new Error("Invalid unwrapped key length.");
    }
    const dekKey = await subtle.importKey(
      "raw",
      dekBytes,
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    const plaintextBuffer = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bodyNonceBytes,
        additionalData: buildAad(id, "body"),
      },
      dekKey,
      bodyBytes,
    );
    return new Uint8Array(plaintextBuffer);
  } finally {
    wipe(passwordBytes);
    wipe(dekBytes);
  }
}

export async function encryptSecret(plaintext) {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new Error("Enter the secret text to encrypt.");
  }
  const plaintextBytes = encoder.encode(plaintext);
  try {
    return await encryptPlaintextBytes(plaintextBytes);
  } finally {
    wipe(plaintextBytes);
  }
}

export async function decryptSecret(payload) {
  const plaintextBytes = await decryptPlaintextBytes(payload);
  try {
    return decoder.decode(plaintextBytes);
  } finally {
    wipe(plaintextBytes);
  }
}

function hasBundleContainerSignature(bytes) {
  return (
    bytes.length >= BUNDLE_MAGIC_HEADER.length &&
    bytes[0] === BUNDLE_MAGIC_HEADER[0] &&
    bytes[1] === BUNDLE_MAGIC_HEADER[1] &&
    bytes[2] === BUNDLE_MAGIC_HEADER[2] &&
    bytes[3] === BUNDLE_MAGIC_HEADER[3] &&
    bytes[6] === BUNDLE_MAGIC_HEADER[6] &&
    bytes[7] === BUNDLE_MAGIC_HEADER[7]
  );
}

export async function encryptSecretBundle({ text = "", file = null } = {}) {
  if (typeof text !== "string") {
    throw new Error("Invalid secret text.");
  }
  const textBytes = encoder.encode(text);
  let headerBytes;
  let containerBytes;
  let compressedBytes;
  let plaintextBytes;
  try {
    if (textBytes.byteLength > MAX_TEXT_BYTES) {
      throw new Error("Secret text exceeds the maximum allowed size.");
    }
    let fileMeta = null;
    let fileBytes = null;
    if (file !== null && file !== undefined) {
      if (typeof file !== "object" || !(file.bytes instanceof Uint8Array)) {
        throw new Error("Invalid file payload.");
      }
      if (file.bytes.byteLength > MAX_FILE_BYTES) {
        throw new Error("File exceeds the 1 MB limit.");
      }
      fileBytes = file.bytes;
      fileMeta = {
        name: sanitizeFileName(file.name),
        type: sanitizeMimeType(file.type),
        size: fileBytes.byteLength,
      };
    }
    if (!fileMeta && text.trim().length === 0) {
      throw new Error("Enter text or attach a file to share.");
    }

    const headerJson = JSON.stringify({
      v: 1,
      text,
      file: fileMeta,
    });
    headerBytes = encoder.encode(headerJson);
    const fileByteLength = fileBytes ? fileBytes.byteLength : 0;
    containerBytes = new Uint8Array(4 + headerBytes.byteLength + fileByteLength);
    new DataView(containerBytes.buffer).setUint32(0, headerBytes.byteLength, false);
    containerBytes.set(headerBytes, 4);
    if (fileBytes) {
      containerBytes.set(fileBytes, 4 + headerBytes.byteLength);
    }

    compressedBytes = await compressBytes(containerBytes);
    if (
      BUNDLE_MAGIC_HEADER.byteLength +
        compressedBytes.byteLength +
        GCM_TAG_BYTES >
      MAX_CIPHERTEXT_BODY_BYTES
    ) {
      throw new Error("Encrypted secret bundle exceeds the maximum allowed size.");
    }

    plaintextBytes = new Uint8Array(
      BUNDLE_MAGIC_HEADER.byteLength + compressedBytes.byteLength,
    );
    plaintextBytes.set(BUNDLE_MAGIC_HEADER, 0);
    plaintextBytes.set(compressedBytes, BUNDLE_MAGIC_HEADER.byteLength);

    const encrypted = await encryptPlaintextBytes(plaintextBytes);
    return {
      ...encrypted,
      stats: {
        originalBytes: containerBytes.byteLength,
        compressedBytes: compressedBytes.byteLength,
      },
    };
  } finally {
    wipe(textBytes);
    wipe(headerBytes);
    wipe(containerBytes);
    wipe(compressedBytes);
    wipe(plaintextBytes);
  }
}

export async function decryptSecretBundle(payload) {
  const plaintextBytes = await decryptPlaintextBytes(payload);
  let decompressedBytes;
  try {
    if (!hasBundleContainerSignature(plaintextBytes)) {
      return {
        text: decoder.decode(plaintextBytes),
        file: null,
        compressed: false,
      };
    }
    if (
      plaintextBytes[4] !== BUNDLE_VERSION ||
      plaintextBytes[5] !== BUNDLE_FLAG_GZIP
    ) {
      throw new Error("Unsupported Secrex bundle format.");
    }

    decompressedBytes = await decompressBytes(
      plaintextBytes.subarray(BUNDLE_MAGIC_HEADER.byteLength),
      MAX_UNCOMPRESSED_BUNDLE_BYTES,
    );
    if (decompressedBytes.byteLength < 4) {
      throw new Error("Invalid Secrex bundle framing.");
    }
    const headerLength = new DataView(
      decompressedBytes.buffer,
      decompressedBytes.byteOffset,
      4,
    ).getUint32(0, false);
    if (
      headerLength === 0 ||
      headerLength > MAX_TEXT_BYTES + 4096 ||
      4 + headerLength > decompressedBytes.byteLength
    ) {
      throw new Error("Invalid Secrex bundle header length.");
    }

    const header = JSON.parse(
      decoder.decode(decompressedBytes.subarray(4, 4 + headerLength)),
    );
    if (!header || typeof header !== "object" || Array.isArray(header) || header.v !== 1) {
      throw new Error("Unsupported Secrex bundle header.");
    }
    const text = header.text === undefined ? "" : header.text;
    if (typeof text !== "string") {
      throw new Error("Invalid Secrex bundle text.");
    }
    const textCheckBytes = encoder.encode(text);
    try {
      if (textCheckBytes.byteLength > MAX_TEXT_BYTES) {
        throw new Error("Secret text exceeds the maximum allowed size.");
      }
    } finally {
      wipe(textCheckBytes);
    }

    const rawFileBytes = decompressedBytes.subarray(4 + headerLength);
    let file = null;
    if (header.file !== null && header.file !== undefined) {
      if (
        typeof header.file !== "object" ||
        Array.isArray(header.file) ||
        typeof header.file.name !== "string" ||
        !Number.isInteger(header.file.size) ||
        header.file.size < 0 ||
        header.file.size > MAX_FILE_BYTES ||
        rawFileBytes.byteLength !== header.file.size
      ) {
        throw new Error("Invalid Secrex bundle file metadata.");
      }
      file = {
        name: sanitizeFileName(header.file.name),
        type: sanitizeMimeType(header.file.type),
        size: rawFileBytes.byteLength,
        bytes: rawFileBytes.slice(),
      };
    } else if (rawFileBytes.byteLength !== 0) {
      throw new Error("Unexpected trailing bytes in Secrex bundle.");
    }

    return {
      text,
      file,
      compressed: true,
    };
  } finally {
    wipe(decompressedBytes);
    wipe(plaintextBytes);
  }
}
