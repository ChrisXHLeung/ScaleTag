import { ml_kem1024 } from './ml-kem-1024.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const APPLICANT_PUBLIC_KEY_V2_VERSION = 0x02;
const ML_KEM_1024_PUBLIC_KEY_BYTES = ml_kem1024.lengths.publicKey;
const ML_KEM_1024_CIPHERTEXT_BYTES = ml_kem1024.lengths.cipherText;
const ML_KEM_1024_SEED_BYTES = ml_kem1024.lengths.seed;
const MIN_SPKI_BYTES = 65;
const MAX_SPKI_BYTES = 128;
const MAX_PICKUP_LOCATION_LENGTH = 300;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/i;
const LOWER_HEX_64_PATTERN = /^[a-f0-9]{64}$/;

function getSubtle() {
  if (!globalThis.crypto?.subtle) {
    throw new Error('WebCrypto API is not available');
  }
  return globalThis.crypto.subtle;
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function wipeBytes(...buffers) {
  for (const buf of buffers) {
    if (buf instanceof Uint8Array) {
      buf.fill(0);
    }
  }
}

function equalBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex) {
  if (typeof hex !== 'string' || !HEX_64_PATTERN.test(hex)) {
    throw new Error('Pickup credential must contain exactly 64 hexadecimal characters');
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function validateAuthKey(authKey) {
  if (typeof authKey !== 'string' || !LOWER_HEX_64_PATTERN.test(authKey)) {
    throw new Error('Pickup auth key must contain exactly 64 lowercase hexadecimal characters');
  }
  return authKey;
}

function validateLocation(location) {
  if (typeof location !== 'string') {
    throw new Error('Pickup location must be a non-empty string');
  }
  const trimmed = location.trim();
  if (!trimmed || trimmed.length > MAX_PICKUP_LOCATION_LENGTH) {
    throw new Error(`Pickup location is required and must be at most ${MAX_PICKUP_LOCATION_LENGTH} characters`);
  }
  return trimmed;
}

function validateContext(context) {
  if (typeof context !== 'string' || context.length === 0) {
    throw new Error('Pickup encryption context must be a non-empty string');
  }
  return context;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new Error('Invalid base64 payload');
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (bytesToBase64(bytes) !== value) {
    throw new Error('Invalid base64 payload');
  }
  return bytes;
}

function parseApplicantPublicKey(applicantPublicKey) {
  const bytes = base64ToBytes(applicantPublicKey);
  if (
    bytes.length >= 3 + MIN_SPKI_BYTES + ML_KEM_1024_PUBLIC_KEY_BYTES &&
    bytes[0] === APPLICANT_PUBLIC_KEY_V2_VERSION
  ) {
    const spkiLen = (bytes[1] << 8) | bytes[2];
    if (
      spkiLen >= MIN_SPKI_BYTES &&
      spkiLen <= MAX_SPKI_BYTES &&
      bytes.length === 3 + spkiLen + ML_KEM_1024_PUBLIC_KEY_BYTES
    ) {
      const spkiBytes = bytes.subarray(3, 3 + spkiLen);
      if (spkiBytes[0] === 0x30) {
        return {
          version: 2,
          spkiBytes,
          kemPublicKey: bytes.subarray(3 + spkiLen),
        };
      }
    }
  }
  throw new Error('Invalid pickup applicant public key');
}

function encodeApplicantPublicKey(spkiBytes, kemPublicKey) {
  if (
    !(spkiBytes instanceof Uint8Array) ||
    spkiBytes.length < MIN_SPKI_BYTES ||
    spkiBytes.length > MAX_SPKI_BYTES ||
    spkiBytes[0] !== 0x30 ||
    !(kemPublicKey instanceof Uint8Array) ||
    kemPublicKey.length !== ML_KEM_1024_PUBLIC_KEY_BYTES
  ) {
    throw new Error('Invalid hybrid public key components');
  }
  const combined = new Uint8Array(3 + spkiBytes.length + kemPublicKey.length);
  combined[0] = APPLICANT_PUBLIC_KEY_V2_VERSION;
  combined[1] = (spkiBytes.length >> 8) & 0xff;
  combined[2] = spkiBytes.length & 0xff;
  combined.set(spkiBytes, 3);
  combined.set(kemPublicKey, 3 + spkiBytes.length);
  return bytesToBase64(combined);
}

async function importPasswordHkdfKey(password) {
  const subtle = getSubtle();
  const passwordBytes = hexToBytes(password);
  try {
    return await subtle.importKey('raw', passwordBytes, 'HKDF', false, ['deriveBits', 'deriveKey']);
  } finally {
    wipeBytes(passwordBytes);
  }
}

async function deriveOwnerLocationKey(password, saltBytes) {
  const subtle = getSubtle();
  const baseKey = await importPasswordHkdfKey(password);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-384',
      salt: saltBytes,
      info: encoder.encode('scaletag:pickup:owner-location:v1'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function deriveGrantCipherKey(combined, iv, applicantPublicKey, ephemeralPublicKey, kemCiphertext, context) {
  const subtle = getSubtle();
  const transcriptDigest = new Uint8Array(
    await subtle.digest(
      'SHA-384',
      encoder.encode(`${applicantPublicKey}:${ephemeralPublicKey}:${kemCiphertext}:${context}`),
    ),
  );
  const info = encoder.encode(`scaletag:pickup:grant-key:v1:${bytesToHex(transcriptDigest)}`);
  const hkdfKey = await subtle.importKey('raw', combined, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-384',
      salt: iv,
      info,
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function derivePickupAuthKey(password) {
  const subtle = getSubtle();
  const baseKey = await importPasswordHkdfKey(password);
  let derived;
  try {
    const bits = await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode('scaletag:pickup:hkdf-salt:v1'),
        info: encoder.encode('scaletag:pickup:auth-key:v1'),
      },
      baseKey,
      256,
    );
    derived = new Uint8Array(bits);
    return bytesToHex(derived);
  } finally {
    wipeBytes(derived);
  }
}

export async function encryptOwnerPickupLocation(password, authKey, location) {
  const subtle = getSubtle();
  const validAuthKey = validateAuthKey(authKey);
  const trimmedLocation = validateLocation(location);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  let plaintextBytes;
  try {
    const key = await deriveOwnerLocationKey(password, salt);
    plaintextBytes = encoder.encode(JSON.stringify({ location: trimmedLocation }));
    const ciphertext = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`scaletag:pickup:owner-location-aad:v1:${validAuthKey}`),
      },
      key,
      plaintextBytes,
    );
    return {
      version: 1,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    wipeBytes(plaintextBytes);
  }
}

export async function decryptOwnerPickupLocation(password, authKey, encryptedPickupLocation) {
  const subtle = getSubtle();
  const validAuthKey = validateAuthKey(authKey);
  const envelope = typeof encryptedPickupLocation === 'string'
    ? JSON.parse(encryptedPickupLocation)
    : encryptedPickupLocation;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.version !== 1) {
    throw new Error('Unsupported encrypted pickup location version');
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17) {
    throw new Error('Invalid encrypted pickup location envelope');
  }

  let plaintextBytes;
  try {
    const key = await deriveOwnerLocationKey(password, salt);
    const plaintextBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`scaletag:pickup:owner-location-aad:v1:${validAuthKey}`),
      },
      key,
      ciphertext,
    );
    plaintextBytes = new Uint8Array(plaintextBuffer);
    const payload = JSON.parse(decoder.decode(plaintextBytes));
    return validateLocation(payload?.location);
  } finally {
    wipeBytes(plaintextBytes);
  }
}

export async function createPickupOwnerCredentials(location) {
  const trimmedLocation = validateLocation(location);
  const passwordBytes = randomBytes(32);
  let password;
  try {
    password = bytesToHex(passwordBytes);
  } finally {
    wipeBytes(passwordBytes);
  }
  const authKey = await derivePickupAuthKey(password);
  const encryptedPickupLocation = await encryptOwnerPickupLocation(password, authKey, trimmedLocation);
  return { password, authKey, encryptedPickupLocation };
}

export async function createPickupApplicantKeyPair() {
  const subtle = getSubtle();
  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const spkiBytes = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
  let pkcs8Bytes;
  let seed;
  let kemSecretKey;
  try {
    pkcs8Bytes = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey));
    seed = randomBytes(ML_KEM_1024_SEED_BYTES);
    const kemKeys = ml_kem1024.keygen(seed);
    kemSecretKey = kemKeys.secretKey;
    const applicantPublicKey = encodeApplicantPublicKey(spkiBytes, kemKeys.publicKey);
    return {
      applicantPublicKey,
      privateKeyBundle: {
        version: 1,
        pkcs8: bytesToBase64(pkcs8Bytes),
        seed: bytesToBase64(seed),
      },
    };
  } finally {
    wipeBytes(pkcs8Bytes, seed, kemSecretKey);
  }
}

export async function encryptPickupLocationForApplicant(applicantPublicKey, location, context) {
  const subtle = getSubtle();
  const parsed = parseApplicantPublicKey(applicantPublicKey);
  const trimmedLocation = validateLocation(location);
  const validContext = validateContext(context);

  const recipientPublicKey = await subtle.importKey(
    'spki',
    parsed.spkiBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ephemeralKeyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const ephemeralSpki = await subtle.exportKey('spki', ephemeralKeyPair.publicKey);
  const ephemeralPublicKey = bytesToBase64(new Uint8Array(ephemeralSpki));

  let ecdhSharedBits;
  let mlKemSharedSecret;
  let combined;
  let plaintextBytes;
  try {
    ecdhSharedBits = new Uint8Array(
      await subtle.deriveBits(
        { name: 'ECDH', public: recipientPublicKey },
        ephemeralKeyPair.privateKey,
        256,
      ),
    );
    const { cipherText: kemCtBytes, sharedSecret } = ml_kem1024.encapsulate(parsed.kemPublicKey);
    mlKemSharedSecret = sharedSecret;
    const kemCiphertext = bytesToBase64(kemCtBytes);

    combined = new Uint8Array(ecdhSharedBits.length + mlKemSharedSecret.length);
    combined.set(ecdhSharedBits, 0);
    combined.set(mlKemSharedSecret, ecdhSharedBits.length);

    const iv = randomBytes(12);
    const cipherKey = await deriveGrantCipherKey(
      combined,
      iv,
      applicantPublicKey,
      ephemeralPublicKey,
      kemCiphertext,
      validContext,
    );
    plaintextBytes = encoder.encode(JSON.stringify({ location: trimmedLocation }));
    const ciphertext = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(
          `scaletag:pickup:grant-aad:v1:${applicantPublicKey}:${ephemeralPublicKey}:${kemCiphertext}:${validContext}`,
        ),
      },
      cipherKey,
      plaintextBytes,
    );
    return {
      version: 1,
      ephemeralPublicKey,
      kemCiphertext,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    wipeBytes(ecdhSharedBits, mlKemSharedSecret, combined, plaintextBytes);
  }
}

export async function decryptPickupLocationForApplicant(
  privateKeyBundle,
  applicantPublicKey,
  encryptedGrant,
  context,
) {
  const subtle = getSubtle();
  const parsed = parseApplicantPublicKey(applicantPublicKey);
  const validContext = validateContext(context);

  const bundle = typeof privateKeyBundle === 'string'
    ? JSON.parse(privateKeyBundle)
    : privateKeyBundle;
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || bundle.version !== 1) {
    throw new Error('Unsupported pickup private key bundle');
  }
  const envelope = typeof encryptedGrant === 'string'
    ? JSON.parse(encryptedGrant)
    : encryptedGrant;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.version !== 1) {
    throw new Error('Unsupported encrypted pickup grant');
  }

  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  if (iv.length !== 12 || ciphertext.length < 17) {
    throw new Error('Invalid encrypted pickup grant envelope');
  }
  const ephemeralSpkiBytes = base64ToBytes(envelope.ephemeralPublicKey);
  if (
    ephemeralSpkiBytes.length < MIN_SPKI_BYTES ||
    ephemeralSpkiBytes.length > MAX_SPKI_BYTES ||
    ephemeralSpkiBytes[0] !== 0x30
  ) {
    throw new Error('Invalid ephemeral public key');
  }
  const kemCtBytes = base64ToBytes(envelope.kemCiphertext);
  if (kemCtBytes.length !== ML_KEM_1024_CIPHERTEXT_BYTES) {
    throw new Error('Invalid ML-KEM ciphertext length');
  }

  let pkcs8Bytes;
  let seedBytes;
  let kemSecretKey;
  let ecdhSharedBits;
  let mlKemSharedSecret;
  let combined;
  let plaintextBytes;
  try {
    pkcs8Bytes = base64ToBytes(bundle.pkcs8);
    seedBytes = base64ToBytes(bundle.seed);
    if (seedBytes.length !== ML_KEM_1024_SEED_BYTES) {
      throw new Error('Invalid ML-KEM seed length');
    }

    const ecdhPrivateKey = await subtle.importKey(
      'pkcs8',
      pkcs8Bytes,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );
    const kemKeys = ml_kem1024.keygen(seedBytes);
    kemSecretKey = kemKeys.secretKey;
    if (!equalBytes(kemKeys.publicKey, parsed.kemPublicKey)) {
      throw new Error('Pickup private key does not match public key');
    }

    const senderEphemeralKey = await subtle.importKey(
      'spki',
      ephemeralSpkiBytes,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    ecdhSharedBits = new Uint8Array(
      await subtle.deriveBits(
        { name: 'ECDH', public: senderEphemeralKey },
        ecdhPrivateKey,
        256,
      ),
    );
    mlKemSharedSecret = ml_kem1024.decapsulate(kemCtBytes, kemSecretKey);
    combined = new Uint8Array(ecdhSharedBits.length + mlKemSharedSecret.length);
    combined.set(ecdhSharedBits, 0);
    combined.set(mlKemSharedSecret, ecdhSharedBits.length);

    const cipherKey = await deriveGrantCipherKey(
      combined,
      iv,
      applicantPublicKey,
      envelope.ephemeralPublicKey,
      envelope.kemCiphertext,
      validContext,
    );
    const plaintextBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(
          `scaletag:pickup:grant-aad:v1:${applicantPublicKey}:${envelope.ephemeralPublicKey}:${envelope.kemCiphertext}:${validContext}`,
        ),
      },
      cipherKey,
      ciphertext,
    );
    plaintextBytes = new Uint8Array(plaintextBuffer);
    const payload = JSON.parse(decoder.decode(plaintextBytes));
    return validateLocation(payload?.location);
  } finally {
    wipeBytes(pkcs8Bytes, seedBytes, kemSecretKey, ecdhSharedBits, mlKemSharedSecret, combined, plaintextBytes);
  }
}
