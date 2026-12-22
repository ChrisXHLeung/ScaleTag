import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  decryptSecretBundle,
  deriveClaim,
  encryptSecretBundle,
  generateRevokeCredentials,
} from "../../public/secrex-crypto.js";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJsonStdin() {
  const raw = readFileSync(0, "utf8");
  return JSON.parse(raw);
}

async function main() {
  const mode = process.argv[2];
  const input = readJsonStdin();

  if (mode === "encrypt") {
    const files = (input.files ?? []).map((f) => ({
      name: f.name,
      type: f.type ?? "application/octet-stream",
      bytes: new Uint8Array(Buffer.from(f.bytesBase64, "base64")),
    }));
    const sealed = await encryptSecretBundle({
      title: input.title ?? "",
      text: input.text ?? "",
      files,
    });
    const revoke = await generateRevokeCredentials(sealed.id);
    process.stdout.write(
      JSON.stringify({
        id: sealed.id,
        password: sealed.password,
        payload: sealed.payload,
        revoke,
        stats: sealed.stats,
      }) + "\n",
    );
    return;
  }

  if (mode === "decrypt") {
    const derivedClaim = await deriveClaim(input.id, input.password);
    const decrypted = await decryptSecretBundle({
      id: input.id,
      password: input.password,
      body: input.body,
      bodyNonce: input.bodyNonce,
      wrapped: input.wrapped,
      wrapNonce: input.wrapNonce,
    });
    const textBytes = Buffer.from(decrypted.text, "utf8");
    const files = decrypted.files.map((f) => {
      const buf = Buffer.from(f.bytes);
      return {
        name: f.name,
        type: f.type,
        size: f.size,
        bytesBase64: buf.toString("base64"),
        sha256: sha256Hex(buf),
      };
    });
    process.stdout.write(
      JSON.stringify({
        derivedClaim,
        compressed: decrypted.compressed,
        title: decrypted.title,
        textBase64: textBytes.toString("base64"),
        textByteLength: textBytes.byteLength,
        textSha256: sha256Hex(textBytes),
        files,
      }) + "\n",
    );
    return;
  }

  throw new Error(`Unsupported mode: ${mode}`);
}

main().catch((err) => {
  process.stderr.write(`${err?.message ?? String(err)}\n`);
  process.exit(1);
});
