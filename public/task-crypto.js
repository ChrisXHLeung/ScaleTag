import { ml_kem1024 } from './vendor/ml-kem-1024.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CONTACT_PUBLIC_KEY_V2_VERSION = 0x02;
const ML_KEM_1024_PUBLIC_KEY_BYTES = ml_kem1024.lengths.publicKey;
const ML_KEM_1024_CIPHERTEXT_BYTES = ml_kem1024.lengths.cipherText;
const ML_KEM_1024_SEED_BYTES = ml_kem1024.lengths.seed;
const MIN_SPKI_BYTES = 65;
const MAX_SPKI_BYTES = 128;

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
  if (typeof hex !== 'string' || !/^[a-f0-9]{64}$/i.test(hex)) {
    throw new Error('Task credential must contain exactly 64 hexadecimal characters');
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Invalid base64 payload');
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function parseContactPublicKey(contactPublicKey) {
  const bytes = base64ToBytes(contactPublicKey);
  if (bytes.length >= MIN_SPKI_BYTES && bytes.length <= MAX_SPKI_BYTES && bytes[0] === 0x30) {
    return { version: 1, spkiBytes: bytes, kemPublicKey: null };
  }
  if (bytes.length >= 3 + MIN_SPKI_BYTES + ML_KEM_1024_PUBLIC_KEY_BYTES && bytes[0] === CONTACT_PUBLIC_KEY_V2_VERSION) {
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
  throw new Error('Invalid task contact public key');
}

function encodeV2ContactPublicKey(spkiBytes, kemPublicKey) {
  if (
    !(spkiBytes instanceof Uint8Array) ||
    spkiBytes.length < MIN_SPKI_BYTES ||
    spkiBytes.length > MAX_SPKI_BYTES ||
    !(kemPublicKey instanceof Uint8Array) ||
    kemPublicKey.length !== ML_KEM_1024_PUBLIC_KEY_BYTES
  ) {
    throw new Error('Invalid v2 public key components');
  }
  const combined = new Uint8Array(3 + spkiBytes.length + kemPublicKey.length);
  combined[0] = CONTACT_PUBLIC_KEY_V2_VERSION;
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

export async function deriveTaskAuthKey(password) {
  const subtle = getSubtle();
  const baseKey = await importPasswordHkdfKey(password);
  const bits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('scaletag:task:hkdf-salt:v1'),
      info: encoder.encode('scaletag:task:auth-key:v1'),
    },
    baseKey,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

async function derivePrivateKeyWrappingKey(password, saltBytes, version) {
  const subtle = getSubtle();
  const baseKey = await importPasswordHkdfKey(password);
  const isV2 = version === 2;
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: isV2 ? 'SHA-384' : 'SHA-256',
      salt: saltBytes,
      info: encoder.encode(
        isV2 ? 'scaletag:task:private-key-wrap:v2' : 'scaletag:task:private-key-wrap:v1',
      ),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function createTaskCredentials() {
  const subtle = getSubtle();
  const password = bytesToHex(randomBytes(32));
  const authKey = await deriveTaskAuthKey(password);
  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const spkiBytes = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8Bytes = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey));

  let seed;
  let kemSecretKey;
  let wrappedPlaintext;
  try {
    seed = randomBytes(ML_KEM_1024_SEED_BYTES);
    const kemKeys = ml_kem1024.keygen(seed);
    kemSecretKey = kemKeys.secretKey;

    const contactPublicKey = encodeV2ContactPublicKey(spkiBytes, kemKeys.publicKey);
    wrappedPlaintext = new Uint8Array(2 + pkcs8Bytes.length + seed.length);
    wrappedPlaintext[0] = (pkcs8Bytes.length >> 8) & 0xff;
    wrappedPlaintext[1] = pkcs8Bytes.length & 0xff;
    wrappedPlaintext.set(pkcs8Bytes, 2);
    wrappedPlaintext.set(seed, 2 + pkcs8Bytes.length);

    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const wrappingKey = await derivePrivateKeyWrappingKey(password, salt, 2);
    const ciphertext = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`scaletag:task:private-key-aad:v2:${contactPublicKey}`),
      },
      wrappingKey,
      wrappedPlaintext,
    );

    return {
      password,
      authKey,
      contactPublicKey,
      encryptedPrivateKey: {
        version: 2,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      },
    };
  } finally {
    wipeBytes(seed, kemSecretKey, pkcs8Bytes, wrappedPlaintext);
  }
}

async function unwrapTaskKeyMaterial(password, contactPublicKey, encryptedPrivateKey, keepKemSecret = false) {
  const subtle = getSubtle();
  if (typeof contactPublicKey !== 'string' || !contactPublicKey) {
    throw new Error('Missing task contact public key');
  }
  const envelope = typeof encryptedPrivateKey === 'string'
    ? JSON.parse(encryptedPrivateKey)
    : encryptedPrivateKey;
  if (!envelope || (envelope.version !== 1 && envelope.version !== 2)) {
    throw new Error('Unsupported encrypted private key version');
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17) {
    throw new Error('Invalid encrypted private key envelope');
  }

  if (envelope.version === 1) {
    const wrappingKey = await derivePrivateKeyWrappingKey(password, salt, 1);
    let pkcs8Bytes;
    try {
      const pkcs8Buffer = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: encoder.encode(`scaletag:task:private-key-aad:v1:${contactPublicKey}`),
        },
        wrappingKey,
        ciphertext,
      );
      pkcs8Bytes = new Uint8Array(pkcs8Buffer);
      const ecdhPrivateKey = await subtle.importKey(
        'pkcs8',
        pkcs8Bytes,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits'],
      );
      return { version: 1, ecdhPrivateKey, mlKemSecretKey: null };
    } finally {
      wipeBytes(pkcs8Bytes);
    }
  }

  const parsedPublicKey = parseContactPublicKey(contactPublicKey);
  if (parsedPublicKey.version !== 2) {
    throw new Error('Mismatched contact public key version');
  }

  const wrappingKey = await derivePrivateKeyWrappingKey(password, salt, 2);
  let unwrapped;
  let seed;
  let kemSecretKey;
  try {
    const plaintextBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`scaletag:task:private-key-aad:v2:${contactPublicKey}`),
      },
      wrappingKey,
      ciphertext,
    );
    unwrapped = new Uint8Array(plaintextBuffer);
    if (unwrapped.length < 2 + 1 + ML_KEM_1024_SEED_BYTES) {
      throw new Error('Invalid encrypted private key payload');
    }
    const pkcs8Len = (unwrapped[0] << 8) | unwrapped[1];
    if (pkcs8Len <= 0 || unwrapped.length !== 2 + pkcs8Len + ML_KEM_1024_SEED_BYTES) {
      throw new Error('Invalid encrypted private key length');
    }
    const pkcs8Bytes = unwrapped.subarray(2, 2 + pkcs8Len);
    seed = unwrapped.subarray(2 + pkcs8Len);

    const ecdhPrivateKey = await subtle.importKey(
      'pkcs8',
      pkcs8Bytes,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );

    const kemKeys = ml_kem1024.keygen(seed);
    kemSecretKey = kemKeys.secretKey;
    if (!equalBytes(kemKeys.publicKey, parsedPublicKey.kemPublicKey)) {
      throw new Error('Task private key does not match public key');
    }

    const resultSecretKey = keepKemSecret ? kemSecretKey : null;
    if (keepKemSecret) {
      kemSecretKey = null;
    }
    return { version: 2, ecdhPrivateKey, mlKemSecretKey: resultSecretKey };
  } finally {
    wipeBytes(unwrapped, seed, kemSecretKey);
  }
}

export async function unwrapTaskPrivateKey(password, contactPublicKey, encryptedPrivateKey) {
  const material = await unwrapTaskKeyMaterial(password, contactPublicKey, encryptedPrivateKey, false);
  return material.ecdhPrivateKey;
}

async function deriveReplyCipherKeyV1(sharedBits, iv, contactPublicKey, ephemeralPublicKey, context) {
  const subtle = getSubtle();
  const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: encoder.encode(`scaletag:task:reply-contact-key:v1:${contactPublicKey}:${ephemeralPublicKey}:${context}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function deriveReplyCipherKeyV2(combined, iv, contactPublicKey, ephemeralPublicKey, kemCiphertext, context) {
  const subtle = getSubtle();
  const transcriptDigest = new Uint8Array(
    await subtle.digest(
      'SHA-384',
      encoder.encode(`${contactPublicKey}:${ephemeralPublicKey}:${kemCiphertext}:${context}`),
    ),
  );
  const info = encoder.encode(`scaletag:task:reply-contact-key:v2:${bytesToHex(transcriptDigest)}`);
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

export async function encryptReplyContact(contactPublicKey, contact, context = '') {
  const subtle = getSubtle();
  if (typeof contactPublicKey !== 'string' || !contactPublicKey) {
    throw new Error('Missing task contact public key');
  }
  const payload = {};
  if (typeof contact?.phone === 'string' && contact.phone.trim()) {
    payload.phone = contact.phone.trim();
  }
  if (typeof contact?.email === 'string' && contact.email.trim()) {
    payload.email = contact.email.trim();
  }
  if (typeof contact?.proof === 'string' && contact.proof.trim()) {
    payload.proof = contact.proof.trim();
  }
  if (!payload.phone && !payload.email && !payload.proof) {
    throw new Error('Reply must include contact details or a private message');
  }

  const parsedPublicKey = parseContactPublicKey(contactPublicKey);
  const recipientPublicKey = await subtle.importKey(
    'spki',
    parsedPublicKey.spkiBytes,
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
  try {
    ecdhSharedBits = new Uint8Array(
      await subtle.deriveBits(
        { name: 'ECDH', public: recipientPublicKey },
        ephemeralKeyPair.privateKey,
        256,
      ),
    );
    const iv = randomBytes(12);

    if (parsedPublicKey.version === 1) {
      const cipherKey = await deriveReplyCipherKeyV1(
        ecdhSharedBits,
        iv,
        contactPublicKey,
        ephemeralPublicKey,
        context,
      );
      const ciphertext = await subtle.encrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: encoder.encode(`scaletag:task:reply-contact-aad:v1:${contactPublicKey}:${ephemeralPublicKey}:${context}`),
        },
        cipherKey,
        encoder.encode(JSON.stringify(payload)),
      );
      return {
        version: 1,
        ephemeralPublicKey,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      };
    }

    const { cipherText: kemCtBytes, sharedSecret } = ml_kem1024.encapsulate(parsedPublicKey.kemPublicKey);
    mlKemSharedSecret = sharedSecret;
    const kemCiphertext = bytesToBase64(kemCtBytes);

    combined = new Uint8Array(ecdhSharedBits.length + mlKemSharedSecret.length);
    combined.set(ecdhSharedBits, 0);
    combined.set(mlKemSharedSecret, ecdhSharedBits.length);

    const cipherKey = await deriveReplyCipherKeyV2(
      combined,
      iv,
      contactPublicKey,
      ephemeralPublicKey,
      kemCiphertext,
      context,
    );
    const ciphertext = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(
          `scaletag:task:reply-contact-aad:v2:${contactPublicKey}:${ephemeralPublicKey}:${kemCiphertext}:${context}`,
        ),
      },
      cipherKey,
      encoder.encode(JSON.stringify(payload)),
    );

    return {
      version: 2,
      ephemeralPublicKey,
      kemCiphertext,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    wipeBytes(ecdhSharedBits, mlKemSharedSecret, combined);
  }
}

export async function decryptReplyContacts(password, task, context = '') {
  const subtle = getSubtle();
  if (!task || typeof task !== 'object') {
    throw new Error('Missing task payload');
  }
  const { contactPublicKey, encryptedPrivateKey, replies } = task;
  const privateItem = task.taskKind === "found" || task.taskKind === "lost";
  if (!Array.isArray(replies)) {
    throw new Error('Task replies must be an array');
  }
  const keyMaterial = await unwrapTaskKeyMaterial(password, contactPublicKey, encryptedPrivateKey, true);

  const decryptedReplies = [];
  try {
    for (const reply of replies) {
      if (!reply?.encryptedContact) {
        decryptedReplies.push({ ...reply });
        continue;
      }
      try {
        const envelope = typeof reply.encryptedContact === 'string'
          ? JSON.parse(reply.encryptedContact)
          : reply.encryptedContact;
        if (!envelope || (envelope.version !== 1 && envelope.version !== 2)) {
          throw new Error('Unsupported encrypted contact version');
        }
        const iv = base64ToBytes(envelope.iv);
        const ciphertext = base64ToBytes(envelope.ciphertext);
        if (iv.length !== 12 || ciphertext.length < 17) {
          throw new Error('Invalid encrypted contact envelope');
        }
        const ephemeralSpkiBytes = base64ToBytes(envelope.ephemeralPublicKey);
        if (ephemeralSpkiBytes.length < MIN_SPKI_BYTES || ephemeralSpkiBytes.length > MAX_SPKI_BYTES) {
          throw new Error('Invalid ephemeral public key');
        }
        const senderEphemeralKey = await subtle.importKey(
          'spki',
          ephemeralSpkiBytes,
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          [],
        );

        let plaintext;
        let ecdhSharedBits;
        let mlKemSharedSecret;
        let combined;
        try {
          ecdhSharedBits = new Uint8Array(
            await subtle.deriveBits(
              { name: 'ECDH', public: senderEphemeralKey },
              keyMaterial.ecdhPrivateKey,
              256,
            ),
          );

          if (envelope.version === 1) {
            if (keyMaterial.version !== 1) {
              throw new Error('Task key version does not support v1 replies');
            }
            const cipherKey = await deriveReplyCipherKeyV1(
              ecdhSharedBits,
              iv,
              contactPublicKey,
              envelope.ephemeralPublicKey,
              context,
            );
            plaintext = await subtle.decrypt(
              {
                name: 'AES-GCM',
                iv,
                additionalData: encoder.encode(
                  `scaletag:task:reply-contact-aad:v1:${contactPublicKey}:${envelope.ephemeralPublicKey}:${context}`,
                ),
              },
              cipherKey,
              ciphertext,
            );
          } else {
            if (keyMaterial.version !== 2 || !keyMaterial.mlKemSecretKey) {
              throw new Error('Task key version does not support v2 replies');
            }
            const kemCtBytes = base64ToBytes(envelope.kemCiphertext);
            if (kemCtBytes.length !== ML_KEM_1024_CIPHERTEXT_BYTES) {
              throw new Error('Invalid ML-KEM ciphertext length');
            }
            mlKemSharedSecret = ml_kem1024.decapsulate(kemCtBytes, keyMaterial.mlKemSecretKey);
            combined = new Uint8Array(ecdhSharedBits.length + mlKemSharedSecret.length);
            combined.set(ecdhSharedBits, 0);
            combined.set(mlKemSharedSecret, ecdhSharedBits.length);

            const cipherKey = await deriveReplyCipherKeyV2(
              combined,
              iv,
              contactPublicKey,
              envelope.ephemeralPublicKey,
              envelope.kemCiphertext,
              context,
            );
            plaintext = await subtle.decrypt(
              {
                name: 'AES-GCM',
                iv,
                additionalData: encoder.encode(
                  `scaletag:task:reply-contact-aad:v2:${contactPublicKey}:${envelope.ephemeralPublicKey}:${envelope.kemCiphertext}:${context}`,
                ),
              },
              cipherKey,
              ciphertext,
            );
          }
        } finally {
          wipeBytes(ecdhSharedBits, mlKemSharedSecret, combined);
        }

        const contact = JSON.parse(decoder.decode(plaintext));
        if (privateItem && (!contact.proof?.trim() ||
            (task.taskKind === "found" && !(contact.phone?.trim() || contact.email?.trim())) ||
            (contact.phone !== undefined && typeof contact.phone !== "string") ||
            (contact.email !== undefined && typeof contact.email !== "string")))
          throw new Error("Incomplete encrypted claim");
        decryptedReplies.push({
          ...reply,
          phone: contact.phone,
          email: contact.email,
          ...(typeof contact.proof === 'string' ? { proof: contact.proof } : {}),
          encryptedContact: undefined,
        });
      } catch (error) {
        if (!privateItem) throw error;
        decryptedReplies.push({ id: reply.id, createdAt: reply.createdAt, unreadable: true });
      }
    }
    return decryptedReplies;
  } finally {
    wipeBytes(keyMaterial.mlKemSecretKey);
  }
}
