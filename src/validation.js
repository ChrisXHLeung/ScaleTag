import { containsBlockedTerm } from "./word-filter.js";

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Task progress. "completed" and "closed" are final and stop new replies.
export const TASK_STATES = ["open", "in_progress", "completed", "closed"];
export const FINAL_TASK_STATES = ["completed", "closed"];
// 256-bit random management key, hex-encoded.
export const MANAGE_KEY_PATTERN = /^[a-f0-9]{64}$/;
const REQUEST_ID_PATTERN = /^[a-f0-9]{24}$/;

// The key travels only in a POST body; never in the URL or logs.
export function manageKeyInput(body) {
  const key =
    body && typeof body === "object" ? (body.key ?? body.authKey) : undefined;
  if (typeof key !== "string" || !MANAGE_KEY_PATTERN.test(key))
    throw new AppError(403, "This management link is invalid for this task.");
  return key;
}

export function taskStateInput(body) {
  const key = manageKeyInput(body);
  if (!TASK_STATES.includes(body.state) && body.state !== "withdrawn")
    throw new AppError(400, "Choose a valid task status.");
  return { key, state: body.state };
}

function text(value, name, max, required = true) {
  if (
    typeof value !== "string" ||
    value.trim().length > max ||
    (required && !value.trim())
  ) {
    throw new AppError(
      400,
      `${name} ${required ? "is required and " : ""}must be at most ${max} characters.`,
    );
  }
  return value.trim();
}

export const BLOCKED_PUBLIC_TEXT_SUFFIX =
  "contains words or phrases that are not allowed in public text. Please edit it and try again.";

export function assertAllowedPublicText(value, name) {
  if (value && containsBlockedTerm(value)) {
    throw new AppError(400, `${name} ${BLOCKED_PUBLIC_TEXT_SUFFIX}`);
  }
  return value;
}

function publicText(value, name, max, required = true) {
  return assertAllowedPublicText(text(value, name, max, required), name);
}

export function coordinates(value) {
  if (
    !value ||
    typeof value.latitude !== "number" ||
    typeof value.longitude !== "number" ||
    !Number.isFinite(value.latitude) ||
    !Number.isFinite(value.longitude) ||
    Math.abs(value.latitude) > 90 ||
    Math.abs(value.longitude) > 180
  ) {
    throw new AppError(
      400,
      "A valid GPS location is required. Allow location access and try again.",
    );
  }
  return { latitude: value.latitude, longitude: value.longitude };
}

function photoInput(images) {
  if (!Array.isArray(images) || images.length > 2) {
    throw new AppError(400, "Upload at most 2 images.");
  }
  return images.map((v) => {
    // Image-enabled routes accept bounded upload data. Full decoding and
    // metadata removal happen asynchronously before any document is stored.
    if (typeof v === "string" && v.startsWith("data:")) {
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ||
          v.length > Math.ceil(1048576 / 3) * 4 + 32)
        throw new AppError(400, "Each image must be a JPEG, PNG or WebP no larger than 1 MiB.");
      return v;
    }
    const raw = text(v, "Image URL", 2048);
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new AppError(400, "Enter a valid HTTPS image URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new AppError(
        400,
        "Images require HTTPS URLs without login credentials.",
      );
    }
    return url.href;
  });
}

function baseInput(body) {
  if (!body || typeof body !== "object")
    throw new AppError(400, "Please complete the poll form.");
  const title = publicText(body.title, "Title", 140);
  const description = publicText(body.description ?? "", "Description", 4000, false);
  const signature = publicText(body.signature, "Signature", 60);
  const images = photoInput(body.images ?? []);
  if (body.retentionAccepted !== true)
    throw new AppError(400, "Please acknowledge the data retention policy.");
  const { visibility = "public" } = body;
  if (!["public", "unlisted"].includes(visibility))
    throw new AppError(400, "Choose a valid post visibility.");
  return {
    title,
    description,
    signature,
    images,
    visibility,
    // Existing polls and clients stay off the map unless they explicitly opt in.
    ...(visibility === "unlisted"
      ? { mapVisible: false }
      : { mapVisible: body.mapVisible === true, location: coordinates(body.location) }),
  };
}

function pollOptionsInput(values) {
  if (
    !Array.isArray(values) ||
    values.length < 2 ||
    values.length > 12
  ) {
    throw new AppError(400, "Provide between 2 and 12 options.");
  }
  const options = values.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return publicText(value, "Option", 120);
    const { startsAt, endsAt } = value;
    if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) ||
        startsAt % 60000 !== 0 || endsAt % 60000 !== 0 || startsAt >= endsAt ||
        startsAt < 0 || endsAt >= Date.UTC(10000, 0, 1))
      throw new AppError(400, "Choose a valid start and end time for this option.");
    return { label: publicText(value.label, "Option", 120), startsAt, endsAt };
  });
  const keys = options.map((option) => {
    if (typeof option === "string") return JSON.stringify([option.toLocaleLowerCase()]);
    return JSON.stringify([option.label.toLocaleLowerCase(), option.startsAt, option.endsAt]);
  });
  if (
    new Set(keys).size !== options.length
  ) {
    throw new AppError(400, "Options must be unique.");
  }
  return options;
}

export function pollInput(body) {
  const common = baseInput(body);
  const options = pollOptionsInput(body.options);
  const { votingHours = 168, resultsVisibility = "live", selectionMode = "single" } = body;
  if (!Number.isInteger(votingHours) || votingHours < 1 || votingHours > 168)
    throw new AppError(400, "Voting must last between 1 and 168 whole hours.");
  if (!["live", "after_close", "organizer_first"].includes(resultsVisibility))
    throw new AppError(400, "Choose when to publish poll results.");
  if (!["single", "multiple"].includes(selectionMode))
    throw new AppError(400, "Choose a valid ballot type.");
  if (body.allowBallotChanges !== undefined && typeof body.allowBallotChanges !== "boolean")
    throw new AppError(400, "Choose a valid ballot change setting.");
  if ((body.allowIfNeeded !== undefined && typeof body.allowIfNeeded !== "boolean") ||
      (body.allowIfNeeded && selectionMode !== "multiple"))
    throw new AppError(400, "If-needed answers require a multiple-choice poll.");
  return {
    ...common, options, votingHours, resultsVisibility, selectionMode,
    ...(body.allowBallotChanges ? { allowBallotChanges: true } : {}),
    ...(body.allowIfNeeded ? { allowIfNeeded: true } : {}),
  };
}

export function pollDecisionVenueInput(value) {
  return publicText(value, "Event location", 240, false) || undefined;
}

export function ownerEditInput(body, type) {
  const key = manageKeyInput(body);
  const changes = {};
  if (Object.hasOwn(body, "title")) changes.title = publicText(body.title, "Title", 140);
  if (Object.hasOwn(body, "description"))
    changes.description = publicText(body.description, "Description", 4000, type !== "poll");
  if (Object.hasOwn(body, "images")) changes.images = photoInput(body.images);
  if (type === "poll" && Object.hasOwn(body, "options")) changes.options = pollOptionsInput(body.options);
  if (type === "task" && Object.hasOwn(body, "reward")) changes.reward = publicText(body.reward, "Reward", 160);
  if (type === "task" && Object.hasOwn(body, "taskDueAt")) changes.taskDueAt = taskDeadlineInput(body.taskDueAt);
  if (type === "sale" && Object.hasOwn(body, "pickupLocation"))
    changes.pickupLocation = publicText(body.pickupLocation, "Pickup location", 300);
  if (type === "sale" && "privatePickupLocation" in body)
    throw new AppError(400, "Plaintext private pickup location is not accepted.");
  if (type === "sale" && Object.hasOwn(body, "encryptedPickupLocation"))
    changes.encryptedPickupLocation = encryptedPickupLocationInput(body.encryptedPickupLocation);
  if (type === "sale" && Object.hasOwn(body, "encryptedPickupGrant"))
    changes.encryptedPickupGrant = encryptedPickupGrantInput(body.encryptedPickupGrant);
  if (type === "sale" && Object.hasOwn(body, "selectedPickupRequestId")) {
    if (typeof body.selectedPickupRequestId !== "string" || !REQUEST_ID_PATTERN.test(body.selectedPickupRequestId))
      throw new AppError(400, "Choose a valid pickup request.");
    changes.selectedPickupRequestId = body.selectedPickupRequestId;
  }
  if (type === "sale" && Object.hasOwn(body, "pickupWindow"))
    changes.pickupWindow = pickupWindowInput(body.pickupWindow);
  if (!Object.keys(changes).length) throw new AppError(400, "Choose something to update.");
  return { key, changes };
}

function taskDeadlineInput(value) {
  if (value !== null && !Number.isSafeInteger(value))
    throw new AppError(400, "Choose a valid date and time for this task.");
  return value;
}

export function encryptedPrivateKeyInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, "A valid encrypted task private key is required.");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !keys.every((k) =>
      ["version", "salt", "iv", "ciphertext"].includes(k),
    ) ||
    (value.version !== 1 && value.version !== 2) ||
    !isBase64Bytes(value.salt, 16, 16) ||
    !isBase64Bytes(value.iv, 12, 12) ||
    !isBase64Bytes(value.ciphertext, 17, 1024)
  ) {
    throw new AppError(400, "Invalid encrypted task private key payload.");
  }
  return {
    version: value.version,
    salt: value.salt,
    iv: value.iv,
    ciphertext: value.ciphertext,
  };
}

export function taskCredentialsInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError(400, "Please complete the task form.");
  }
  if (
    "password" in body ||
    "manageKey" in body ||
    "privateKey" in body ||
    "phone" in body ||
    "email" in body
  ) {
    throw new AppError(
      400,
      "Plaintext task credentials or contact details are not accepted.",
    );
  }
  if (
    typeof body.authKey !== "string" ||
    !MANAGE_KEY_PATTERN.test(body.authKey)
  ) {
    throw new AppError(400, "A valid task authentication key is required.");
  }
  const keyVersion = contactPublicKeyVersion(body.contactPublicKey);
  if (!keyVersion) {
    throw new AppError(400, "A valid task contact public key is required.");
  }
  const encryptedPrivateKey = encryptedPrivateKeyInput(body.encryptedPrivateKey);
  if (encryptedPrivateKey.version !== keyVersion) {
    throw new AppError(400, "Task key and encrypted private key versions must match.");
  }
  return {
    authKey: body.authKey,
    contactPublicKey: body.contactPublicKey,
    encryptedPrivateKey,
  };
}

export function taskInput(body) {
  if (!body || typeof body !== "object")
    throw new AppError(400, "Please complete the task form.");
  const wanted = body.taskKind === "wanted";
  const found = body.taskKind === "found";
  const lost = body.taskKind === "lost";
  if (body.taskKind !== undefined && !wanted && !found && !lost)
    throw new AppError(400, "Choose a valid task type.");
  if (wanted && Object.hasOwn(body, "reward"))
    throw new AppError(400, "Item requests are for free items only.");
  const credentials = taskCredentialsInput(body);
  // Share publication validation; task content has no voting options.
  const common = baseInput({
    ...body,
    signature: body.signature || "Anonymous",
  });
  if (found && (common.images.length || Object.hasOwn(body, "reward")))
    throw new AppError(400, "Found notices cannot include photos or a reward.");
  if (lost && (common.images.length || Object.hasOwn(body, "reward")))
    throw new AppError(400, "Lost notices cannot include photos or a reward.");
  const taskDueAt = body.taskDueAt === undefined ? null : taskDeadlineInput(body.taskDueAt);
  if (body.taskKind && taskDueAt !== null)
    throw new AppError(400, "Only local tasks can have a help deadline.");
  return {
    ...common,
    type: "task",
    options: [],
    description: publicText(body.description, "Description", 4000),
    ...(body.taskKind ? { taskKind: body.taskKind } : { reward: publicText(body.reward, "Reward", 160) }),
    ...(taskDueAt === null ? {} : { taskDueAt }),
    ...credentials,
  };
}

// Reply names and messages are public. These patterns catch the common ways
// people paste an email address or phone number into a public field. They are
// a safety net, not a guarantee: dates, prices and times are deliberately not
// matched (e.g. "2026-11-09 10:00" or "CAD 30").
const PUBLIC_EMAIL_PATTERN = /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i;
const PUBLIC_PHONE_PATTERN =
  /(?:^|[^\d])(?:\+\d[\d\s()/.#x-]{7,}\d|\(?\d{3}\)?[\s/.-]?\d{3}[\s/.-]?\d{4}|\d{3}[\s/.-]\d{4})(?!\d)/i;
export function looksLikeContact(value) {
  const normalized = value.normalize("NFKC");
  return PUBLIC_EMAIL_PATTERN.test(normalized) || PUBLIC_PHONE_PATTERN.test(normalized);
}
export const CONTACT_IN_PUBLIC_TEXT =
  "Your name and message are public. Remove the phone number or email address from them. If this task offers private contact fields, use those instead.";
export const LEGACY_TASK_NO_REPLIES =
  "This older task has no private management link, so its poster cannot retrieve contact details. It no longer accepts replies.";
export const LEGACY_TASK_CONTACTS = LEGACY_TASK_NO_REPLIES;
export const REPLY_CONTACT_REQUIRED =
  "Provide a phone number or email address, or both. Only the task creator can see them.";

const ML_KEM_1024_KEY_BYTES = 1568;

function decodeBase64Bytes(value, minBytes, maxBytes) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return null;
  }
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.length < minBytes ||
    bytes.length > maxBytes ||
    bytes.toString("base64") !== value
  ) {
    return null;
  }
  return bytes;
}

function isBase64Bytes(value, minBytes, maxBytes) {
  return decodeBase64Bytes(value, minBytes, maxBytes) !== null;
}

function contactPublicKeyVersion(value) {
  const bytes = decodeBase64Bytes(value, 65, 1 + 2 + 128 + ML_KEM_1024_KEY_BYTES);
  if (!bytes) return 0;
  if (bytes.length <= 128) return bytes[0] === 0x30 ? 1 : 0;
  if (bytes[0] !== 0x02 || bytes.length < 1 + 2 + 65 + ML_KEM_1024_KEY_BYTES) {
    return 0;
  }
  const spkiLen = bytes.readUInt16BE(1);
  return spkiLen >= 65 &&
    spkiLen <= 128 &&
    bytes.length === 1 + 2 + spkiLen + ML_KEM_1024_KEY_BYTES
    ? 2
    : 0;
}

export function encryptedContactInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, REPLY_CONTACT_REQUIRED);
  }
  const version = value.version;
  const expectedKeys =
    version === 1
      ? ["version", "ephemeralPublicKey", "iv", "ciphertext"]
      : version === 2
        ? ["version", "ephemeralPublicKey", "kemCiphertext", "iv", "ciphertext"]
        : null;
  const keys = Object.keys(value);
  if (
    !expectedKeys ||
    keys.length !== expectedKeys.length ||
    !keys.every((k) => expectedKeys.includes(k)) ||
    !isBase64Bytes(value.ephemeralPublicKey, 65, 128) ||
    (version === 2 &&
      !isBase64Bytes(
        value.kemCiphertext,
        ML_KEM_1024_KEY_BYTES,
        ML_KEM_1024_KEY_BYTES,
      )) ||
    !isBase64Bytes(value.iv, 12, 12) ||
    !isBase64Bytes(value.ciphertext, 17, 1024)
  ) {
    throw new AppError(400, "Invalid encrypted contact payload.");
  }
  return {
    version,
    ephemeralPublicKey: value.ephemeralPublicKey,
    ...(version === 2 ? { kemCiphertext: value.kemCiphertext } : {}),
    iv: value.iv,
    ciphertext: value.ciphertext,
  };
}

// Validates reply fields. New replies require a task with a private management link;
// legacy tasks without one cannot accept replies because contacts cannot be retrieved.
export function replyInput(body) {
  if (!body || typeof body !== "object")
    throw new AppError(400, "Please complete your reply.");
  if (body.privateClaim === true) {
    if (body.privacyAccepted !== true ||
        Object.keys(body).some(key => !["privateClaim", "privacyAccepted", "encryptedContact"].includes(key)))
      throw new AppError(400, "Submit ownership details in the encrypted claim form.");
    return { privateClaim: true, encryptedContact: encryptedContactInput(body.encryptedContact) };
  }
  if ("phone" in body || "email" in body)
    throw new AppError(
      400,
      "Plaintext contact details are not accepted. Submit encryptedContact instead.",
    );
  const message = text(body.message, "Reply", 2000);
  const name = text(body.name || "Anonymous", "Name", 60);
  if (looksLikeContact(message) || looksLikeContact(name))
    throw new AppError(400, CONTACT_IN_PUBLIC_TEXT);
  assertAllowedPublicText(message, "Reply");
  assertAllowedPublicText(name, "Name");
  const encryptedContact = encryptedContactInput(body.encryptedContact);
  // A new acknowledgement field: older clients that showed the previous
  // "contact details are public" notice must reload to see the current terms.
  if (body.privacyAccepted !== true)
    throw new AppError(
      400,
      "Please confirm that your name and message will be public and that contact details stay private to the task creator. Reload the page if you do not see this notice.",
    );
  return { message, name, encryptedContact };
}

export function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}


export function encryptedPickupLocationInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, "A valid encrypted pickup location is required.");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !keys.every((k) => ["version", "salt", "iv", "ciphertext"].includes(k)) ||
    value.version !== 1 ||
    !isBase64Bytes(value.salt, 16, 16) ||
    !isBase64Bytes(value.iv, 12, 12) ||
    !isBase64Bytes(value.ciphertext, 17, 2048)
  ) {
    throw new AppError(400, "Invalid encrypted pickup location payload.");
  }
  return {
    version: 1,
    salt: value.salt,
    iv: value.iv,
    ciphertext: value.ciphertext,
  };
}

export function pickupApplicantPublicKeyInput(value) {
  const bytes = decodeBase64Bytes(
    value,
    1 + 2 + 65 + ML_KEM_1024_KEY_BYTES,
    1 + 2 + 128 + ML_KEM_1024_KEY_BYTES,
  );
  if (!bytes || bytes[0] !== 0x02) {
    throw new AppError(400, "A valid pickup applicant public key is required.");
  }
  const spkiLen = bytes.readUInt16BE(1);
  if (
    spkiLen < 65 ||
    spkiLen > 128 ||
    bytes.length !== 1 + 2 + spkiLen + ML_KEM_1024_KEY_BYTES ||
    bytes[3] !== 0x30
  ) {
    throw new AppError(400, "A valid pickup applicant public key is required.");
  }
  return value;
}

export function encryptedPickupGrantInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(400, "A valid encrypted pickup grant is required.");
  }
  const expectedKeys = ["version", "ephemeralPublicKey", "kemCiphertext", "iv", "ciphertext"];
  const keys = Object.keys(value);
  const ephemeralBytes = decodeBase64Bytes(value.ephemeralPublicKey, 65, 128);
  if (
    keys.length !== expectedKeys.length ||
    !keys.every((k) => expectedKeys.includes(k)) ||
    value.version !== 1 ||
    !ephemeralBytes ||
    ephemeralBytes[0] !== 0x30 ||
    !isBase64Bytes(value.kemCiphertext, ML_KEM_1024_KEY_BYTES, ML_KEM_1024_KEY_BYTES) ||
    !isBase64Bytes(value.iv, 12, 12) ||
    !isBase64Bytes(value.ciphertext, 17, 2048)
  ) {
    throw new AppError(400, "Invalid encrypted pickup grant payload.");
  }
  return {
    version: 1,
    ephemeralPublicKey: value.ephemeralPublicKey,
    kemCiphertext: value.kemCiphertext,
    iv: value.iv,
    ciphertext: value.ciphertext,
  };
}

function pickupWindowInput(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value?.startsAt) || !Number.isSafeInteger(value?.endsAt) ||
      value.startsAt >= value.endsAt)
    throw new AppError(400, "Choose a pickup start and end time in order.");
  return { startsAt: value.startsAt, endsAt: value.endsAt };
}

export function saleInput(body) {
  const common = baseInput({ ...body, images: [], signature: body?.signature || "Anonymous" });
  const { quantity = 1 } = body;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99)
    throw new AppError(400, "Enter a whole quantity from 1 to 99.");
  if (body.pickupByRequest !== undefined && typeof body.pickupByRequest !== "boolean")
    throw new AppError(400, "Choose a valid pickup method.");
  if (quantity > 1 && body.pickupByRequest)
    throw new AppError(400, "Multiple items require direct pickup.");
  const description = publicText(body.description, "Description", 4000);
  const pickupWindowField = Object.hasOwn(body, "pickupWindow")
    ? { pickupWindow: pickupWindowInput(body.pickupWindow) }
    : {};
  if (body.pickupByRequest === true) {
    if (
      "privatePickupLocation" in body ||
      "pickupLocation" in body ||
      "password" in body ||
      "manageKey" in body
    ) {
      throw new AppError(400, "Plaintext private pickup location is not accepted.");
    }
    if (typeof body.authKey !== "string" || !MANAGE_KEY_PATTERN.test(body.authKey)) {
      throw new AppError(400, "A valid pickup authentication key is required.");
    }
    const encryptedPickupLocation = encryptedPickupLocationInput(body.encryptedPickupLocation);
    return {
      ...common,
      type: "sale",
      options: [],
      description,
      giveawayVersion: 1,
      pickupByRequest: true,
      authKey: body.authKey,
      encryptedPickupLocation,
      ...pickupWindowField,
    };
  }
  if ("privatePickupLocation" in body) {
    throw new AppError(400, "Plaintext private pickup location is not accepted.");
  }
  if ("encryptedPickupLocation" in body || "authKey" in body) {
    throw new AppError(400, "Choose a valid pickup method.");
  }
  return {
    ...common,
    type: "sale",
    options: [],
    description,
    pickupLocation: publicText(body.pickupLocation, "Pickup location", 300),
    giveawayVersion: 1,
    ...(quantity > 1 ? { quantity, remainingQuantity: quantity } : {}),
    ...pickupWindowField,
  };
}
export function offerInput(body) {
  if (!body || typeof body !== "object")
    throw new AppError(400, "Please complete your reply.");
  const message = text(body.message, "Reply", 2000);
  const name = text(body.name || "Anonymous", "Name", 60);
  const phone = text(body.phone ?? "", "Phone", 40, false);
  const email = text(body.email ?? "", "Email", 254, false);
  if (looksLikeContact(message) || looksLikeContact(name))
    throw new AppError(400, CONTACT_IN_PUBLIC_TEXT);
  assertAllowedPublicText(message, "Reply");
  assertAllowedPublicText(name, "Name");
  if (phone && (!/^[+0-9(). #x-]+$/i.test(phone) || phone.replace(/\D/g, "").length < 5 || phone.replace(/\D/g, "").length > 20))
    throw new AppError(400, "Enter a valid phone number.");
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
    throw new AppError(400, "Enter a valid email address.");
  if (body.privacyAccepted !== true)
    throw new AppError(400, "Please confirm the privacy notice.");
  const reply = { message, name, phone, email };
  if (body.nonBindingAccepted !== true)
    throw new AppError(400, "Confirm that your offer is non-binding communication only. ScaleTag does not handle payments, transactions, reservations or completed sales.");
  const amount = text(body.amount, "Offer", 160);
  if (looksLikeContact(amount)) throw new AppError(400, CONTACT_IN_PUBLIC_TEXT);
  // An offer is a price, never a free-text public contact channel. Permit
  // a plain nonnegative decimal with one optional currency prefix/suffix.
  const number = "(?:0|[1-9]\\d{0,8}|[1-9]\\d{0,2}(?:,\\d{3}){1,2})(?:\\.\\d{1,2})?";
  const currency = "(?:[A-Z]{3}|[A-Z]{0,2}\\$|[€£¥])";
  if (!new RegExp(`^(?:${number}|${currency}\\s*${number}|${number}\\s+${currency})$`).test(amount))
    throw new AppError(400, "Enter a nonnegative offer amount with up to two decimal places and an optional currency, for example CAD 40 or $40.50. Keep contact details in the private fields.");
  return { ...reply, amount };
}
