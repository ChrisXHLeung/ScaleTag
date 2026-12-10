import { join, resolve } from "node:path";
import { PollStore } from "./store.js";
import { createApp } from "./app.js";
import { SecrexStore } from "./secrex-store.js";
import { parseEncryptionKey } from "./encryption.js";

process.umask(0o077);
function positive(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw Error(`Invalid ${name}`);
  return value;
}
const port = positive("PORT", 3000);
const host = process.env.HOST ?? "127.0.0.1";
if (!["127.0.0.1", "0.0.0.0"].includes(host))
  throw Error("HOST must be 127.0.0.1 or 0.0.0.0");
const origin = process.env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`;
if (process.env.NODE_ENV === "production" && !origin.startsWith("https://"))
  throw Error("Production requires an HTTPS PUBLIC_ORIGIN");
if (process.env.NODE_ENV === "production") {
  if (!process.env.SCALETAG_ENCRYPTION_KEY)
    throw Error("Production requires SCALETAG_ENCRYPTION_KEY");
  parseEncryptionKey(process.env.SCALETAG_ENCRYPTION_KEY).fill(0);
}
const Store = process.env.STORAGE_BACKEND === "sqlite"
  ? (await import("./sqlite-store.js")).SQLiteStore : PollStore;
if (process.env.STORAGE_BACKEND && !["json", "sqlite"].includes(process.env.STORAGE_BACKEND))
  throw Error("STORAGE_BACKEND must be json or sqlite");
const directory = resolve(process.env.DATA_DIR ?? "./data");
const store = new Store(directory, {
  maxPolls: positive("MAX_POLLS", 10000),
  maxVotes: positive("MAX_VOTES_PER_POLL", 50000),
  reportReviewEnabled: process.env.SCALETAG_REPORT_REVIEW === "1",
});
await store.init();
let trafficDb;
if (!store.traffic) {
  const { openDatabase } = await import("./database.js");
  const { TrafficCounters } = await import("./traffic.js");
  trafficDb = openDatabase(join(directory, "traffic.sqlite"));
  trafficDb.pragma("busy_timeout=3000");
  store.traffic = new TrafficCounters(trafficDb, async operation => trafficDb.transaction(operation).immediate(), store.clock());
}
const secrex = new SecrexStore(directory);
await secrex.init();
const app = createApp(store, {
  origin,
  secrex,
  createLimit: positive("CREATE_LIMIT_PER_MINUTE", 20),
  instance: process.env.INSTANCE_ID ?? "single",
  revision: process.env.APP_REVISION ?? "development",
  ready: () => !draining && (store.ready?.() ?? true),
});
let draining = false;
let sweeping = false;
const cleanup = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await secrex.sweep();
    await store.sweep();
    await store.traffic.sweep(store.clock());
  } catch (e) {
    console.error("Retention cleanup failed:", e.code ?? e.name);
  } finally {
    sweeping = false;
  }
}, 30000);
cleanup.unref();
const server = app.listen(port, host, () =>
  console.log(`ScaleTag listening on ${host}:${port}`),
);
server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    draining = true;
    clearInterval(cleanup);
    server.close(() => {
      secrex.close();
      store.close?.();
      trafficDb?.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  });
