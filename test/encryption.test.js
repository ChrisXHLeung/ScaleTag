import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import { ml_kem1024 } from '../public/vendor/ml-kem-1024.js';
import {
  parseEncryptionKey,
  encryptDocument,
  decryptDocument,
  createTaskCredentials,
  deriveTaskAuthKey,
  encryptReplyContact,
  decryptReplyContacts,
  unwrapTaskPrivateKey,
} from '../src/encryption.js';

const encoder = new TextEncoder();

function flipBase64Byte(b64, index = 0, mask = 1) {
  const buf = Buffer.from(b64, 'base64');
  buf[index] ^= mask;
  return buf.toString('base64');
}

async function createV1TaskCredentials() {
  const subtle = webcrypto.subtle;
  const password = randomBytes(32).toString('hex');
  const authKey = await deriveTaskAuthKey(password);
  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const spki = Buffer.from(await subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', keyPair.privateKey));
  const contactPublicKey = spki.toString('base64');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const baseKey = await subtle.importKey('raw', Buffer.from(password, 'hex'), 'HKDF', false, ['deriveKey']);
  const wrappingKey = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('scaletag:task:private-key-wrap:v1') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const ciphertext = Buffer.from(
    await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(`scaletag:task:private-key-aad:v1:${contactPublicKey}`) },
      wrappingKey,
      pkcs8,
    ),
  );
  return {
    password,
    authKey,
    contactPublicKey,
    encryptedPrivateKey: {
      version: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    },
  };
}

async function encryptV1ReplyDirect(contactPublicKey, payload, context = '') {
  const subtle = webcrypto.subtle;
  const recipientKey = await subtle.importKey(
    'spki',
    Buffer.from(contactPublicKey, 'base64'),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephemeralPublicKey = Buffer.from(await subtle.exportKey('spki', eph.publicKey)).toString('base64');
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: recipientKey }, eph.privateKey, 256);
  const iv = randomBytes(12);
  const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const cipherKey = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: encoder.encode(`scaletag:task:reply-contact-key:v1:${contactPublicKey}:${ephemeralPublicKey}:${context}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const ciphertext = Buffer.from(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encoder.encode(`scaletag:task:reply-contact-aad:v1:${contactPublicKey}:${ephemeralPublicKey}:${context}`),
      },
      cipherKey,
      encoder.encode(JSON.stringify(payload)),
    ),
  );
  return {
    version: 1,
    ephemeralPublicKey,
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

test('AES-GCM authenticates document, key, record identity and ciphertext', () => {
  const key = parseEncryptionKey(randomBytes(32).toString('hex'));
  const value = { question: 'private content', votes: 12 };
  const encrypted = encryptDocument(value, key, 'post:123');
  assert.deepEqual(decryptDocument(encrypted, key, 'post:123'), value);
  assert.ok(!encrypted.includes('private content'));
  assert.notEqual(encryptDocument(value, key, 'post:123'), encrypted);
  assert.throws(() => decryptDocument(encrypted, randomBytes(32), 'post:123'));
  assert.throws(() => decryptDocument(encrypted, key, 'post:456'));
  const changed = JSON.parse(encrypted);
  const bytes = Buffer.from(changed.ciphertext, 'base64');
  bytes[0] ^= 1;
  changed.ciphertext = bytes.toString('base64');
  assert.throws(() => decryptDocument(JSON.stringify(changed), key, 'post:123'));
  assert.throws(() => parseEncryptionKey('invalid'));
});

test('task contact asymmetric encryption separates auth and decryption keys and protects phone/email', async () => {
  const creds = await createTaskCredentials();
  assert.match(creds.password, /^[a-f0-9]{64}$/);
  assert.match(creds.authKey, /^[a-f0-9]{64}$/);
  assert.notEqual(creds.authKey, creds.password);
  assert.equal(await deriveTaskAuthKey(creds.password), creds.authKey);

  const c1 = await encryptReplyContact(creds.contactPublicKey, { phone: '+1 (416) 555-0123' });
  const c2 = await encryptReplyContact(creds.contactPublicKey, { email: 'helper@example.com' });
  const c3 = await encryptReplyContact(creds.contactPublicKey, { phone: '416-555-0124', email: 'both@example.com' });
  for (const envelope of [c1, c2, c3]) {
    const serialized = JSON.stringify(envelope);
    assert.ok(!serialized.includes('416'));
    assert.ok(!serialized.includes('example.com'));
  }

  // The server-visible authKey cannot unwrap the private key or decrypt contacts.
  await assert.rejects(
    unwrapTaskPrivateKey(creds.authKey, creds.contactPublicKey, creds.encryptedPrivateKey),
  );
  await assert.rejects(
    decryptReplyContacts(creds.authKey, {
      contactPublicKey: creds.contactPublicKey,
      encryptedPrivateKey: creds.encryptedPrivateKey,
      replies: [{ id: '1', name: 'A', message: 'Hi', createdAt: 1, encryptedContact: c1 }],
    }),
  );

  // Tampered ciphertext or mismatched context is rejected.
  const otherCreds = await createTaskCredentials();
  await assert.rejects(
    unwrapTaskPrivateKey(creds.password, otherCreds.contactPublicKey, creds.encryptedPrivateKey),
  );
  const tampered = { ...c2, ciphertext: Buffer.from(c2.ciphertext, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b)).toString('base64') };
  await assert.rejects(
    decryptReplyContacts(creds.password, {
      contactPublicKey: creds.contactPublicKey,
      encryptedPrivateKey: creds.encryptedPrivateKey,
      replies: [{ id: '1', name: 'A', message: 'Hi', createdAt: 1, encryptedContact: tampered }],
    }),
  );
  const boundContact = await encryptReplyContact(creds.contactPublicKey, { phone: '416-555-9999' }, 'task:abc');
  await assert.rejects(
    decryptReplyContacts(
      creds.password,
      {
        contactPublicKey: creds.contactPublicKey,
        encryptedPrivateKey: creds.encryptedPrivateKey,
        replies: [{ id: '1', name: 'A', message: 'Hi', createdAt: 1, encryptedContact: boundContact }],
      },
      'task:xyz',
    ),
  );

  const decrypted = await decryptReplyContacts(creds.password, {
    contactPublicKey: creds.contactPublicKey,
    encryptedPrivateKey: creds.encryptedPrivateKey,
    replies: [
      { id: '1', name: 'A', message: 'M1', createdAt: 1, encryptedContact: c1 },
      { id: '2', name: 'B', message: 'M2', createdAt: 2, encryptedContact: c2 },
      { id: '3', name: 'C', message: 'M3', createdAt: 3, encryptedContact: c3 },
    ],
  });
  assert.deepEqual(
    decrypted.map((r) => [r.phone, r.email, r.encryptedContact]),
    [
      ['+1 (416) 555-0123', undefined, undefined],
      [undefined, 'helper@example.com', undefined],
      ['416-555-0124', 'both@example.com', undefined],
    ],
  );
});

test('FIPS 203 ML-KEM-1024 deterministic keygen, encaps/decaps, and implicit rejection', () => {
  assert.equal(ml_kem1024.lengths.seed, 64);
  assert.equal(ml_kem1024.lengths.publicKey, 1568);
  assert.equal(ml_kem1024.lengths.secretKey, 3168);
  assert.equal(ml_kem1024.lengths.cipherText, 1568);
  const seed = randomBytes(64);
  const kp1 = ml_kem1024.keygen(seed);
  const kp2 = ml_kem1024.keygen(seed);
  assert.equal(kp1.publicKey.length, 1568);
  assert.equal(kp1.secretKey.length, 3168);
  assert.deepEqual(kp1.publicKey, kp2.publicKey);
  assert.deepEqual(kp1.secretKey, kp2.secretKey);

  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(kp1.publicKey);
  assert.equal(cipherText.length, 1568);
  assert.equal(sharedSecret.length, 32);
  const decapsulated = ml_kem1024.decapsulate(cipherText, kp1.secretKey);
  assert.deepEqual(decapsulated, sharedSecret);

  // Implicit rejection: tampered ciphertext yields a 32B pseudorandom key != sharedSecret without throwing.
  const tamperedCt = new Uint8Array(cipherText);
  tamperedCt[0] ^= 0x01;
  const rejectedSecret = ml_kem1024.decapsulate(tamperedCt, kp1.secretKey);
  assert.equal(rejectedSecret.length, 32);
  assert.notDeepEqual(rejectedSecret, sharedSecret);
});

test('v2 hybrid ECDH P-256 + ML-KEM-1024 round-trip and negative tamper checks', async () => {
  const creds = await createTaskCredentials();
  assert.equal(creds.encryptedPrivateKey.version, 2);
  assert.deepEqual(Object.keys(creds.encryptedPrivateKey).sort(), [
    'ciphertext',
    'iv',
    'salt',
    'version',
  ]);
  const rawPub = Buffer.from(creds.contactPublicKey, 'base64');
  assert.equal(rawPub.length, 1662);
  assert.equal(rawPub[0], 0x02);
  assert.equal(rawPub.readUInt16BE(1), 91);
  assert.equal(rawPub[3], 0x30);
  assert.equal(Buffer.from(creds.encryptedPrivateKey.salt, 'base64').length, 16);
  assert.equal(Buffer.from(creds.encryptedPrivateKey.iv, 'base64').length, 12);
  assert.equal(Buffer.from(creds.encryptedPrivateKey.ciphertext, 'base64').length, 220);
  assert.equal(await deriveTaskAuthKey(creds.password), creds.authKey);

  const context = 'task:hybrid-v2-roundtrip';
  const envelope = await encryptReplyContact(
    creds.contactPublicKey,
    { phone: '+1 (416) 555-0188', email: 'hybrid-v2@example.com', proof: 'Blue tag 42' },
    context,
  );
  assert.equal(envelope.version, 2);
  assert.deepEqual(Object.keys(envelope).sort(), [
    'ciphertext',
    'ephemeralPublicKey',
    'iv',
    'kemCiphertext',
    'version',
  ]);
  assert.equal(Buffer.from(envelope.ephemeralPublicKey, 'base64').length, 91);
  assert.equal(Buffer.from(envelope.kemCiphertext, 'base64').length, 1568);
  assert.equal(Buffer.from(envelope.iv, 'base64').length, 12);
  assert.ok(Buffer.from(envelope.ciphertext, 'base64').length >= 17);

  const [decrypted] = await decryptReplyContacts(
    creds.password,
    {
      contactPublicKey: creds.contactPublicKey,
      encryptedPrivateKey: creds.encryptedPrivateKey,
      replies: [{ id: 'r1', name: 'Helper', message: 'On my way', createdAt: 1, encryptedContact: envelope }],
    },
    context,
  );
  assert.equal(decrypted.phone, '+1 (416) 555-0188');
  assert.equal(decrypted.email, 'hybrid-v2@example.com');
  assert.equal(decrypted.proof, 'Blue tag 42');
  assert.equal(decrypted.encryptedContact, undefined);

  // Wrong password (valid 64-hex and authKey) must fail unwrap and decrypt.
  const wrongPassword = (creds.password[0] === 'a' ? 'b' : 'a') + creds.password.slice(1);
  for (const badPassword of [wrongPassword, creds.authKey]) {
    await assert.rejects(
      unwrapTaskPrivateKey(badPassword, creds.contactPublicKey, creds.encryptedPrivateKey),
    );
    await assert.rejects(
      decryptReplyContacts(
        badPassword,
        {
          contactPublicKey: creds.contactPublicKey,
          encryptedPrivateKey: creds.encryptedPrivateKey,
          replies: [{ id: 'r1', name: 'Helper', message: 'Hi', createdAt: 1, encryptedContact: envelope }],
        },
        context,
      ),
    );
  }

  // Generate another valid P-256 SPKI key to test ephemeralPublicKey substitution without curve-parse error.
  const otherEcdh = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const otherEphemeralSpki = Buffer.from(await webcrypto.subtle.exportKey('spki', otherEcdh.publicKey)).toString('base64');

  const tamperCases = [
    ['mutated kemCiphertext (head)', { ...envelope, kemCiphertext: flipBase64Byte(envelope.kemCiphertext, 0) }, context],
    ['mutated kemCiphertext (tail)', { ...envelope, kemCiphertext: flipBase64Byte(envelope.kemCiphertext, 1567) }, context],
    ['mutated ephemeralPublicKey (bit flip)', { ...envelope, ephemeralPublicKey: flipBase64Byte(envelope.ephemeralPublicKey, 40) }, context],
    ['mutated ephemeralPublicKey (valid key swap)', { ...envelope, ephemeralPublicKey: otherEphemeralSpki }, context],
    ['mutated context', envelope, 'task:different-context'],
    ['empty context', envelope, ''],
    ['mutated ciphertext', { ...envelope, ciphertext: flipBase64Byte(envelope.ciphertext, 0) }, context],
    ['mutated iv', { ...envelope, iv: flipBase64Byte(envelope.iv, 0) }, context],
  ];

  for (const [label, tamperedEnvelope, decryptContext] of tamperCases) {
    await assert.rejects(
      decryptReplyContacts(
        creds.password,
        {
          contactPublicKey: creds.contactPublicKey,
          encryptedPrivateKey: creds.encryptedPrivateKey,
          replies: [{ id: 'r1', name: 'Helper', message: 'Hi', createdAt: 1, encryptedContact: tamperedEnvelope }],
        },
        decryptContext,
      ),
      `Expected rejection for ${label}`,
    );
  }

  // Mutated contactPublicKey or downgrade to v1 envelope on a v2 task must reject.
  await assert.rejects(
    unwrapTaskPrivateKey(
      creds.password,
      flipBase64Byte(creds.contactPublicKey, 100),
      creds.encryptedPrivateKey,
    ),
  );
  const v1Creds = await createV1TaskCredentials();
  const v1Envelope = await encryptV1ReplyDirect(v1Creds.contactPublicKey, { email: 'downgrade@example.com' }, context);
  await assert.rejects(
    decryptReplyContacts(
      creds.password,
      {
        contactPublicKey: creds.contactPublicKey,
        encryptedPrivateKey: creds.encryptedPrivateKey,
        replies: [{ id: 'r1', name: 'Helper', message: 'Hi', createdAt: 1, encryptedContact: v1Envelope }],
      },
      context,
    ),
  );
});

test('backward compatibility: v1 task + v1 reply decryption and encryptReplyContact on v1 key produces v1 ciphertext', async () => {
  const v1Creds = await createV1TaskCredentials();
  assert.equal(Buffer.from(v1Creds.contactPublicKey, 'base64').length, 91);
  assert.equal(v1Creds.encryptedPrivateKey.version, 1);

  const context = 'task:legacy-v1';
  const encryptedByModule = await encryptReplyContact(
    v1Creds.contactPublicKey,
    { phone: '+1 416 555 0101', email: 'v1-module@example.com' },
    context,
  );
  assert.equal(encryptedByModule.version, 1);
  assert.equal(Object.hasOwn(encryptedByModule, 'kemCiphertext'), false);
  assert.deepEqual(Object.keys(encryptedByModule).sort(), [
    'ciphertext',
    'ephemeralPublicKey',
    'iv',
    'version',
  ]);

  const encryptedByLegacy = await encryptV1ReplyDirect(
    v1Creds.contactPublicKey,
    { email: 'v1-direct@example.com' },
    context,
  );

  const unwrapped = await unwrapTaskPrivateKey(
    v1Creds.password,
    v1Creds.contactPublicKey,
    v1Creds.encryptedPrivateKey,
  );
  assert.equal(unwrapped.algorithm.name, 'ECDH');

  const decrypted = await decryptReplyContacts(
    v1Creds.password,
    {
      contactPublicKey: v1Creds.contactPublicKey,
      encryptedPrivateKey: v1Creds.encryptedPrivateKey,
      replies: [
        { id: 'r1', name: 'A', message: 'M1', createdAt: 1, encryptedContact: encryptedByModule },
        { id: 'r2', name: 'B', message: 'M2', createdAt: 2, encryptedContact: encryptedByLegacy },
      ],
    },
    context,
  );
  assert.deepEqual(
    decrypted.map((r) => [r.phone, r.email, r.encryptedContact]),
    [
      ['+1 416 555 0101', 'v1-module@example.com', undefined],
      [undefined, 'v1-direct@example.com', undefined],
    ],
  );

  // A v1 task key must reject a v2 reply envelope.
  const v2Creds = await createTaskCredentials();
  const v2Envelope = await encryptReplyContact(v2Creds.contactPublicKey, { email: 'v2@example.com' }, context);
  await assert.rejects(
    decryptReplyContacts(
      v1Creds.password,
      {
        contactPublicKey: v1Creds.contactPublicKey,
        encryptedPrivateKey: v1Creds.encryptedPrivateKey,
        replies: [{ id: 'r3', name: 'C', message: 'M3', createdAt: 3, encryptedContact: v2Envelope }],
      },
      context,
    ),
  );
});
