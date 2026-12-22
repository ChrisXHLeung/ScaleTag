import test from "node:test";
import assert from "./evidence.mjs";
import {
  mkdtemp,
  rm,
  readFile,
  readdir,
  writeFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomBytes, webcrypto } from "node:crypto";
import { request as httpRequest } from "node:http";
import { PollStore, DAY, voterHash } from "../src/store.js";
import { SQLiteStore } from "../src/sqlite-store.js";
import { createApp } from "../src/app.js";
import { pollInput, distanceKm } from "../src/validation.js";
import { createTaskCredentials, deriveTaskAuthKey, encryptReplyContact, decryptReplyContacts } from "../public/task-crypto.js";
import {
  createPickupOwnerCredentials,
  encryptOwnerPickupLocation,
  decryptOwnerPickupLocation,
  createPickupApplicantKeyPair,
  encryptPickupLocationForApplicant,
  decryptPickupLocationForApplicant,
} from "../public/pickup-crypto.js";

const origin = "https://scaletag.test";
const input = (overrides = {}) => ({
  title: "A better neighborhood?",
  description: "Choose one.",
  signature: "Neighbor",
  options: ["More trees", "More benches"],
  images: [],
  location: { latitude: 43.6532, longitude: -79.3832 },
  retentionAccepted: true,
  ...overrides,
});
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-test-"));
  let now = Date.UTC(2026, 9, 26, 12);
  const store = new PollStore(directory, { clock: () => now, ...options });
  await store.init();
  const server = createApp(store, {
    origin: options.origin ?? origin,
    createLimit: options.createLimit ?? 1000,
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const request = (path, data, cookie, headers = {}) =>
    fetch(url + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        ...(data === undefined
          ? {}
          : { origin, "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  async function create(overrides) {
    const r = await request("/api/polls", input(overrides));
    assert.public.equal(r.status, 201);
    return r.json();
  }
  async function session(id) {
    const r = await request(`/api/polls/${id}`);
    return r.headers.get("set-cookie").split(";")[0];
  }
  return {
    url,
    store,
    directory,
    request,
    create,
    session,
    now: () => now,
    advance: (delta) => {
      now += delta;
    },
  };
}

test("the Canadian public domains accept only matching trusted POST origins", async (t) => {
  const f = await fixture(t, { origin: "https://scaletag.top" });
  function create(host, origin) {
    return new Promise((resolve, reject) => {
      const request = httpRequest(f.url + "/api/polls", {
        method: "POST",
        headers: { host, origin, "content-type": "application/json" },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
      request.end(JSON.stringify(input()));
    });
  }
  assert.public.equal(await create("www.scaletag.top", "https://www.scaletag.top"), 201);
  assert.public.equal(await create("scaletag.top", "https://scaletag.top"), 201);
  assert.public.equal(await create("www.scaletag.top", "https://scaletag.top"), 403);
  assert.public.equal(await create("scaletag.top", "https://www.scaletag.top"), 403);
  assert.public.equal(await create("other.example", "https://other.example"), 403);
});

test("server controls duration; only validated fields are persisted; data is private", async (t) => {
  const f = await fixture(t);
  const p = await f.create({
    createdAt: 1,
    endsAt: 1,
    deleteAt: 1,
    voters: { injected: true },
    totalVotes: 500,
  });
  assert.equal(p.createdAt, f.now());
  assert.equal(p.endsAt - p.createdAt, 7 * DAY);
  assert.equal(p.deleteAt - p.createdAt, 30 * DAY);
  assert.public.equal(p.totalVotes, 0);
  assert.equal(p.location, undefined);
  assert.equal(p.voters, undefined);
  const disk = JSON.parse(
    await readFile(join(f.directory, `${p.id}.json`), "utf8"),
  );
  assert.deepEqual(disk.location, input().location);
  assert.deepEqual(disk.voters, {});
  assert.equal(
    (await stat(join(f.directory, `${p.id}.json`))).mode & 0o777,
    0o600,
  );
  const response = await f.request(`/api/polls/${p.id}`);
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, new RegExp(`Path=/api/polls/${p.id}(;|$)`));
  assert.match(cookie, /Max-Age=604800/);
  assert.public.equal(response.headers.get("cache-control"), "no-store, max-age=0");
});

test("missing GPS, multi-select, invalid input, and insecure image URLs are rejected", async (t) => {
  const f = await fixture(t);
  for (const body of [
    input({ location: null }),
    input({ location: { latitude: 100, longitude: 0 } }),
    input({ title: " " }),
    input({ options: ["same", " SAME "] }),
    input({ options: ["Only one"] }),
    input({ images: ["http://example.com/a.jpg"] }),
    input({ images: ["javascript:alert(1)"] }),
    input({ images: ["https://user:secret@example.com/a.jpg"] }),
    input({ retentionAccepted: false }),
  ]) {
    assert.public.equal((await f.request("/api/polls", body)).status, 400);
  }
  const p = await f.create();
  const cookie = await f.session(p.id);
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: [1, 2] }, cookie))
      .status,
    400,
  );
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: 99 }, cookie))
      .status,
    400,
  );
});

test("concurrent requests from one browser count exactly once", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  const cookie = await f.session(p.id);
  const replies = await Promise.all(
    Array.from({ length: 30 }, () =>
      f.request(`/api/polls/${p.id}/votes`, { optionId: 1 }, cookie),
    ),
  );
  assert.equal(replies.filter((r) => r.status === 200).length, 1);
  assert.equal(replies.filter((r) => r.status === 409).length, 29);
  const result = await (
    await f.request(`/api/polls/${p.id}`, undefined, cookie)
  ).json();
  assert.public.equal(result.totalVotes, 1);
  assert.public.equal(result.options[0].votes, 1);
  assert.public.equal(result.hasVoted, true);
});

test("direct giveaways update the remaining quantity and become claimed at zero", async (t) => {
  const f = await fixture(t);
  const body = input({ title: "Four moving boxes", pickupLocation: "Library", images: [], quantity: 4 });
  for (const quantity of [0, 1.5, 100, "4", null])
    assert.public.equal((await f.request("/api/sales", { ...body, quantity })).status, 400);
  const post = await f.request("/api/sales", body);
  assert.public.equal(post.status, 201);
  const sale = await post.json();
  assert.public.equal(sale.quantity, 4);
  assert.public.equal(sale.remainingQuantity, 4);
  const path = `/api/sales/${sale.id}`;
  const update = (expected, remainingQuantity, key = sale.manageKey) =>
    f.request(path + "/quantity", { key, expected, remainingQuantity });
  assert.public.equal((await update(4, 2, "0".repeat(64))).status, 403);
  assert.public.equal((await update(4, 5)).status, 400);
  const changed = await update(4, 2);
  assert.public.equal(changed.status, 200);
  assert.public.equal((await changed.json()).remainingQuantity, 2);
  assert.public.equal((await update(4, 2)).status, 200);
  assert.public.equal((await update(4, 1)).status, 409);
  const detail = await (await f.request(path)).json();
  assert.public.equal(detail.saleState, "open");
  assert.public.equal(detail.remainingQuantity, 2);
  const list = await (await f.request("/api/posts/search", { type: "sale" })).json();
  assert.public.equal(list.polls.find(item => item.id === sale.id).remainingQuantity, 2);
  const social = await (await f.request(`/api/posts/${sale.id}/social`)).json();
  assert.public.equal(social.remainingQuantity, 2);
  const finished = await (await update(2, 0)).json();
  assert.equal(finished.saleState, "claimed");
  assert.public.equal(finished.remainingQuantity, 0);
  assert.equal(finished.pickupLocation, undefined);
  assert.public.equal((await update(0, 1)).status, 409);
  assert.public.equal((await update(2, 0)).status, 200);
  const multiPickupCreds = await createPickupOwnerCredentials("Library");
  assert.public.equal((await f.request("/api/sales", {
    ...body, pickupByRequest: true, authKey: multiPickupCreds.authKey, encryptedPickupLocation: multiPickupCreds.encryptedPickupLocation,
  })).status, 400);
  assert.public.equal((await f.request("/api/sales", {
    ...body, pickupByRequest: true, privatePickupLocation: "Library",
  })).status, 400);
});

test("an opted-in poll accepts anonymous ballot changes and withdrawals until closing", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ allowBallotChanges: true, selectionMode: "multiple", options: ["A", "B", "C"] });
  const path = `/api/polls/${poll.id}`;
  const a = await f.session(poll.id);
  const b = await f.session(poll.id);
  const vote = async (operation, data, session = a) => f.request(path + operation, data, session);
  assert.public.equal((await vote("/ballot", { optionIds: [2, 3] }, b)).status, 409);
  const voted = await vote("/votes", { optionIds: [1, 2] });
  assert.public.equal(voted.status, 200);
  assert.public.deepEqual((await voted.json()).yourOptionIds, [1, 2]);
  assert.public.equal((await (await f.request(path, undefined, b)).json()).yourOptionIds, undefined);
  assert.public.equal((await vote("/votes", { optionIds: [2] })).status, 409);
  assert.public.equal((await vote("/ballot", { optionIds: [2, 2] })).status, 400);
  const changed = await (await vote("/ballot", { optionIds: [2, 3] })).json();
  assert.public.deepEqual(changed.yourOptionIds, [2, 3]);
  assert.public.deepEqual(changed.options.map(option => option.votes), [0, 1, 1]);
  assert.public.equal(changed.totalVotes, 1);
  const withdrawn = await (await vote("/ballot", { withdraw: true })).json();
  assert.public.equal(withdrawn.hasVoted, false);
  assert.public.equal(withdrawn.totalVotes, 0);
  assert.public.deepEqual(withdrawn.options.map(option => option.votes), [0, 0, 0]);
  assert.equal((await (await f.request(path + "/manage", { key: poll.manageKey })).json()).canEditOptions, false);
  assert.public.equal((await vote("/votes", { optionIds: [3] })).status, 200);
  const closed = await f.request(path + "/state", { key: poll.manageKey, state: "closed" });
  assert.public.equal(closed.status, 200);
  assert.public.equal((await vote("/ballot", { withdraw: true })).status, 409);
  assert.public.equal((await (await f.request(path, undefined, a)).json()).yourOptionIds, undefined);
  assert.deepEqual((await f.store.read(poll.id)).data.voters, {});
});

test("publish and revise a poll decision with an optional calendar event", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ title: "Game night, bring snacks", options: ["Friday", "Saturday"], resultsVisibility: "after_close" });
  const path = `/api/polls/${poll.id}`;
  const cookie = await f.session(poll.id);
  const key = poll.manageKey;
  const startsAt = Date.UTC(2027, 0, 2, 20);
  const endsAt = startsAt + 3600000;
  const confirm = (decision, password = key) =>
    f.request(`${path}/state`, { key: password, state: "confirmed", decision });
  assert.public.equal((await f.request(`${path}/event.ics`)).status, 404);
  assert.public.equal((await confirm({ optionId: 2 }, "0".repeat(64))).status, 403);
  assert.public.equal((await confirm({ optionId: 99 })).status, 400);
  assert.public.equal((await confirm({ optionId: 2, startsAt })).status, 400);
  assert.public.equal((await confirm({ optionId: 2, startsAt, endsAt: startsAt })).status, 400);
  assert.public.equal((await f.request(`${path}/votes`, { optionId: 1 }, cookie)).status, 200);
  const result = await confirm({ optionId: 2 });
  assert.public.equal(result.status, 200);
  const closed = await result.json();
  assert.public.equal(closed.status, "closed");
  assert.public.equal(closed.resultsHidden, false);
  assert.public.equal(closed.totalVotes, 1);
  assert.public.equal(closed.decision.optionId, 2);
  assert.public.equal((await f.request(`${path}/votes`, { optionId: 2 }, cookie)).status, 409);
  assert.public.equal((await f.request(`${path}/event.ics`)).status, 404);

  const event = { optionId: 2, startsAt, endsAt };
  assert.public.equal((await confirm(event)).status, 200);
  const detail = await (await f.request(path)).json();
  assert.equal(detail.decision.startsAt, startsAt);
  assert.equal(detail.decision.endsAt, endsAt);
  assert.equal(detail.manageKey, undefined);
  const download = await f.request(`${path}/event.ics`);
  assert.public.match(download.headers.get("content-type"), /^text\/calendar/);
  assert.match(download.headers.get("x-robots-tag"), /noindex/);
  const content = await download.text();
  assert.ok(content.includes("DTSTART:20270102T200000Z\r\nDTEND:20270102T210000Z"));
  assert.ok(content.includes("SUMMARY:Game night\\, bring snacks"));
  assert.ok(content.includes("DESCRIPTION:Saturday\\nhttp"));
  assert.ok(content.includes("SEQUENCE:1"));
  assert.public.equal((await confirm(event)).status, 200);
  assert.equal(await (await f.request(`${path}/event.ics`)).text(), content);
  await f.request(`${path}/state`, { key, state: "withdrawn" });
  assert.public.equal((await f.request(`${path}/event.ics`)).status, 404);
});

test("a poll organizer can publish and revise an optional location without moving the poll's map pin", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ mapVisible: true });
  const path = `/api/polls/${poll.id}`;
  const optionId = poll.options[0].id;
  const startsAt = Date.UTC(2027, 0, 2, 20);
  const endsAt = startsAt + 3600000;
  const times = { optionId, startsAt, endsAt };
  const confirm = (decision, key = poll.manageKey) =>
    f.request(path + "/state", { key, state: "confirmed", decision });
  const detail = async () => (await f.request(path)).json();
  const mapPosition = async () => (await (await f.request("/api/map/search", {})).json())
    .polls.find(({ id }) => id === poll.id).position;
  const position = await mapPosition();

  assert.public.equal((await confirm({ optionId, venue: "Library" }, "0".repeat(64))).status, 403);
  for (const venue of [null, { name: "Library" }, "X".repeat(241)]) {
    assert.public.equal((await confirm({ optionId, venue })).status, 400);
  }
  const blocked = await confirm({ optionId, venue: "Near osti hall" });
  assert.public.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /^Event location contains words or phrases/);
  assert.public.equal((await confirm({ optionId, startsAt, venue: "Library" })).status, 400);
  const unaffected = await detail();
  assert.public.equal(unaffected.status, "open");
  assert.equal(unaffected.endsAt, poll.endsAt);
  assert.public.equal(unaffected.decision, undefined);

  assert.public.equal((await confirm({ optionId })).status, 200);
  const initial = (await detail()).decision;
  assert.public.equal(initial.venue, undefined);
  assert.public.equal(initial.revision, 0);
  const venue = "Bridge Hall, Room; B \\ west\r\nEND:VEVENT\r\n" + "東館".repeat(45);
  assert.public.equal((await confirm({ optionId, venue: `  ${venue}  ` })).status, 200);
  const untimed = (await detail()).decision;
  assert.equal(untimed.venue, venue);
  assert.public.equal(untimed.revision, 1);
  assert.public.equal((await f.request(path + "/event.ics")).status, 404);
  f.advance(1000);
  assert.public.equal((await confirm({ optionId })).status, 200);
  assert.public.equal((await confirm({ optionId, venue: `  ${venue}  ` })).status, 200);
  assert.deepEqual((await detail()).decision, untimed);

  assert.public.equal((await confirm(times)).status, 200);
  const firstCalendar = await f.request(path + "/event.ics");
  assert.public.equal(firstCalendar.status, 200);
  const content = await firstCalendar.text();
  const unfolded = content.replace(/\r\n[ \t]/g, "").split("\r\n");
  assert.ok(content.includes("\r\n "));
  assert.ok(content.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
  const escapedVenue = "Bridge Hall\\, Room\\; B \\\\ west\\nEND:VEVENT\\n" + "東館".repeat(45);
  assert.equal(unfolded.find(line => line.startsWith("LOCATION:")), `LOCATION:${escapedVenue}`);
  assert.public.equal(unfolded.filter(line => line === "END:VEVENT").length, 1);
  assert.ok(unfolded.includes("SEQUENCE:2"));

  f.advance(1000);
  const changed = await confirm({ ...times, venue: "North library" });
  assert.public.equal(changed.status, 200);
  assert.public.equal((await changed.json()).decision.revision, 3);
  assert.public.equal((await confirm({ ...times, venue: "X".repeat(241) })).status, 400);
  assert.public.equal((await confirm({ ...times, venue: "  North library " })).status, 200);
  const after = (await detail()).decision;
  assert.public.equal(after.revision, 3);
  assert.public.equal(after.venue, "North library");
  const revised = (await (await f.request(path + "/event.ics")).text()).split("\r\n");
  for (const prefix of ["UID:", "DTSTART:", "DTEND:"]) {
    assert.equal(revised.find(line => line.startsWith(prefix)), unfolded.find(line => line.startsWith(prefix)));
  }
  assert.ok(revised.includes("SEQUENCE:3"));
  assert.ok(revised.includes("LOCATION:North library"));

  assert.public.equal((await confirm({ ...times, venue: " " })).status, 200);
  assert.public.equal((await detail()).decision.venue, undefined);
  assert.public.equal((await detail()).decision.revision, 4);
  assert.ok(!(await (await f.request(path + "/event.ics")).text()).includes("LOCATION:"));
  const longest = "X".repeat(240);
  assert.public.equal((await confirm({ optionId, venue: longest })).status, 200);
  assert.equal((await detail()).decision.venue, longest);
  assert.public.equal((await confirm({ optionId, venue: "" })).status, 200);
  assert.public.equal((await detail()).decision.venue, undefined);
  assert.public.equal((await detail()).decision.revision, 6);
  assert.public.equal((await f.request(path + "/event.ics")).status, 404);
  assert.deepEqual(await mapPosition(), position);
  assert.deepEqual((await f.store.read(poll.id)).data.location, input().location);
});

test("availability polls count firm and if-needed answers separately without exposing other ballots", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({
    selectionMode: "multiple", allowIfNeeded: true, allowBallotChanges: true,
    resultsVisibility: "after_close", options: ["Library", "Park"],
  });
  assert.public.equal(poll.allowIfNeeded, true);
  const path = `/api/polls/${poll.id}`;
  const first = await f.session(poll.id);
  const second = await f.session(poll.id);
  const submit = (options, cookie, update = false) => f.request(
    path + (update ? "/ballot" : "/votes"), options, cookie,
  );
  const overlapping = await submit({ optionIds: [1], ifNeededOptionIds: [1] }, first);
  assert.public.equal(overlapping.status, 400);
  const tentative = await submit({ optionIds: [], ifNeededOptionIds: [2] }, first);
  assert.public.equal(tentative.status, 200);
  const own = await tentative.json();
  assert.public.deepEqual(own.yourOptionIds, []);
  assert.public.deepEqual(own.yourIfNeededOptionIds, [2]);
  assert.ok(own.options.every(option => option.votes === undefined && option.ifNeededVotes === undefined));
  const other = await (await f.request(path, undefined, second)).json();
  assert.public.equal(other.yourOptionIds, undefined);
  assert.public.equal(other.yourIfNeededOptionIds, undefined);
  assert.public.equal((await submit({ optionIds: [], ifNeededOptionIds: [] }, second)).status, 200);
  assert.public.equal((await submit({ optionIds: [1], ifNeededOptionIds: [2] }, first, true)).status, 200);
  assert.public.equal((await submit({ withdraw: true, ifNeededOptionIds: [2] }, first, true)).status, 400);
  const withdrawal = await submit({ withdraw: true }, first, true);
  assert.public.equal(withdrawal.status, 200);
  assert.public.equal((await withdrawal.json()).hasVoted, false);
  assert.public.equal((await submit({ optionIds: [1], ifNeededOptionIds: [2] }, first)).status, 200);

  const closed = await (await f.request(path + "/state", { key: poll.manageKey, state: "closed" })).json();
  assert.public.equal(closed.totalVotes, 2);
  assert.public.deepEqual(closed.options.map(option => [option.votes, option.ifNeededVotes]), [[1, 0], [0, 1]]);
  assert.public.equal(closed.yourIfNeededOptionIds, undefined);

  const regular = await f.create({ selectionMode: "multiple" });
  const regularCookie = await f.session(regular.id);
  assert.public.equal((await f.request(`/api/polls/${regular.id}/votes`,
    { optionIds: [1], ifNeededOptionIds: [2] }, regularCookie)).status, 400);
  assert.public.equal((await f.request("/api/polls", input({ allowIfNeeded: true }))).status, 400);
});

test("scheduled choices survive hidden results, edits, and anonymous voting", async (t) => {
  const f = await fixture(t);
  const startsAt = Date.UTC(2027, 0, 2, 20);
  const endsAt = startsAt + 3600000;
  const first = { label: "Library", startsAt, endsAt };
  const second = { label: "Library", startsAt: startsAt + DAY, endsAt: endsAt + DAY };
  const base = { selectionMode: "multiple", resultsVisibility: "after_close" };
  for (const invalid of [
    [first, { ...first, label: "library" }],
    ["Park", { label: "Library", startsAt }],
    ["Park", { ...first, startsAt: startsAt + 1 }],
    ["Park", { ...first, startsAt: endsAt }],
  ]) assert.public.equal((await f.request("/api/polls", input({ ...base, options: invalid }))).status, 400);
  const poll = await f.create({ ...base, options: [first, second, "Park"] });
  const path = `/api/polls/${poll.id}`;
  const cookie = await f.session(poll.id);
  const initial = await (await f.request(path, undefined, cookie)).json();
  assert.deepEqual(initial.options, [
    { id: 1, ...first }, { id: 2, ...second }, { id: 3, label: "Park" },
  ]);
  const edit = (changes) => f.request(`${path}/edit`, { key: poll.manageKey, ...changes });
  const edited = await edit({ title: "New title" });
  assert.public.equal(edited.status, 200);
  const updated = await edited.json();
  assert.deepEqual(updated.options.map(({ id, ...option }) => option), [first, second, { label: "Park" }]);
  const reordered = await (await edit({ options: [second, first, "Park"] })).json();
  assert.deepEqual(reordered.options.map(({ id, ...option }) => option), [second, first, { label: "Park" }]);
  assert.public.equal((await f.request(`${path}/votes`, { optionIds: [1] }, cookie)).status, 400);
  const activeIds = reordered.options.slice(0, 2).map(option => option.id);
  assert.public.equal((await f.request(`${path}/votes`, { optionIds: activeIds }, cookie)).status, 200);
  assert.public.equal((await edit({ options: [first, second, "Park"] })).status, 409);
  const closed = await (await f.request(`${path}/state`, { key: poll.manageKey, state: "closed" })).json();
  assert.public.deepEqual(closed.options.map(option => option.votes), [1, 1, 0]);
  assert.equal(closed.options[0].startsAt, second.startsAt);
});

test("multiple-choice polls count anonymous ballots atomically and conceal results until close", async (t) => {
  const f = await fixture(t);
  assert.public.equal((await f.request("/api/polls", input({ selectionMode: "ranked" }))).status, 400);
  const poll = await f.create({ selectionMode: "multiple", resultsVisibility: "after_close", options: ["Friday", "Saturday", "Sunday"] });
  assert.public.equal(poll.selectionMode, "multiple");
  assert.public.equal(poll.resultsHidden, true);
  const path = `/api/polls/${poll.id}/votes`;
  const first = await f.session(poll.id);
  for (const ballot of [{ optionId: 1 }, { optionIds: [] }, { optionIds: [1, 1] }, { optionIds: [1, 99] }, { optionId: 1, optionIds: [1, 2] }]) {
    assert.public.equal((await f.request(path, ballot, first)).status, 400);
  }
  assert.public.equal((await f.request(path, { optionIds: [1, 2] })).status, 403);
  const results = await Promise.all(Array.from({ length: 4 }, () => f.request(path, { optionIds: [1, 2] }, first)));
  assert.public.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409]);
  const ballot = await results.find(r => r.ok).json();
  assert.public.equal(ballot.hasVoted, true);
  assert.public.equal(ballot.totalVotes, undefined);
  assert.ok(ballot.options.every(o => o.votes === undefined));
  assert.public.equal((await f.request(path, { optionIds: [2, 3] }, await f.session(poll.id))).status, 200);
  const file = JSON.parse(await readFile(join(f.directory, `${poll.id}.json`), "utf8"));
  assert.ok(Object.values(file.voters).every(value => value === true));
  const closed = await (await f.request(`/api/polls/${poll.id}/state`, { key: poll.manageKey, state: "closed" })).json();
  assert.public.equal(closed.totalVotes, 2);
  assert.public.deepEqual(closed.options.map(o => o.votes), [1, 2, 1]);

  const single = await f.create();
  const legacy = await f.session(single.id);
  const singlePath = `/api/polls/${single.id}/votes`;
  assert.public.equal((await f.request(singlePath, { optionIds: [1, 2] }, legacy)).status, 400);
  assert.public.equal((await f.request(singlePath, { optionId: 1 }, legacy)).status, 200);
});

test("concurrent distinct votes survive restart and sum correctly", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  const cookies = await Promise.all(
    Array.from({ length: 40 }, () => f.session(p.id)),
  );
  const replies = await Promise.all(
    cookies.map((cookie, i) =>
      f.request(`/api/polls/${p.id}/votes`, { optionId: (i % 2) + 1 }, cookie),
    ),
  );
  assert.ok(replies.every((r) => r.status === 200));
  const fresh = new PollStore(f.directory, { clock: f.now });
  await fresh.init();
  const result = await fresh.get(p.id);
  assert.public.equal(result.totalVotes, 40);
  assert.public.deepEqual(
    result.options.map((o) => o.votes),
    [20, 20],
  );
  const disk = await readFile(join(f.directory, `${p.id}.json`), "utf8");
  for (const cookie of cookies) {
    const token = cookie.split("=")[1];
    assert.ok(!disk.includes(token));
    assert.ok(disk.includes(voterHash(token)));
  }
  assert.ok(!disk.includes("ipAddress"));
});

test("cookies differ between polls and a cookie from another poll cannot cast a vote", async (t) => {
  const f = await fixture(t);
  const a = await f.create(),
    b = await f.create();
  const ca = await f.session(a.id),
    cb = await f.session(b.id);
  assert.notEqual(ca, cb);
  assert.public.equal(
    (await f.request(`/api/polls/${b.id}/votes`, { optionId: 1 }, ca)).status,
    403,
  );
  assert.public.equal(
    (await f.request(`/api/polls/${b.id}/votes`, { optionId: 1 }, cb)).status,
    200,
  );
});

test("voting ends at exactly 168 hours; results and QR remain; identifiers are cleared", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  const cookie = await f.session(p.id);
  f.advance(7 * DAY - 1);
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: 1 }, cookie))
      .status,
    200,
  );
  f.advance(1);
  const other = `st_${p.id}=${"a".repeat(64)}`;
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: 2 }, other))
      .status,
    409,
  );
  const result = await (await f.request(`/api/polls/${p.id}`)).json();
  assert.public.equal(result.status, "closed");
  assert.public.equal(result.totalVotes, 1);
  assert.public.equal((await f.request(`/vote/${p.id}`)).status, 200);
  assert.public.equal((await f.request(`/api/polls/${p.id}/qr.png`)).status, 200);
  await f.store.sweep();
  const disk = JSON.parse(
    await readFile(join(f.directory, `${p.id}.json`), "utf8"),
  );
  assert.deepEqual(disk.voters, {});
  assert.public.equal(disk.totalVotes, 1);
});

test("short polls can hide all public counts until their chosen deadline", async (t) => {
  const f = await fixture(t);
  for (const overrides of [
    { votingHours: 0 }, { votingHours: 169 }, { votingHours: 1.5 },
    { votingHours: "6" }, { resultsVisibility: "invalid" },
  ]) {
    assert.public.equal((await f.request("/api/polls", input(overrides))).status, 400);
  }
  const p = await f.create({ votingHours: 6, resultsVisibility: "after_close", mapVisible: true });
  assert.public.equal(p.endsAt - p.createdAt, 6 * 3600000);
  assert.equal(p.deleteAt - p.createdAt, 30 * DAY);
  const cookie = await f.session(p.id);
  const cast = await f.request(`/api/polls/${p.id}/votes`, { optionId: 1 }, cookie);
  assert.public.equal(cast.status, 200);
  const vote = await cast.json();
  assert.public.equal(vote.hasVoted, true);
  const detail = await (await f.request(`/api/polls/${p.id}`)).json();
  const list = await (await f.request("/api/posts")).json();
  const map = await (await f.request("/api/map/search", {})).json();
  for (const view of [p, vote, detail, list.polls[0], map.polls[0]]) {
    assert.public.equal(view.resultsHidden, true);
    assert.public.equal(Object.hasOwn(view, "totalVotes"), false);
    for (const option of view.options ?? []) assert.public.equal(Object.hasOwn(option, "votes"), false);
  }
  f.advance(6 * 3600000);
  assert.public.equal((await f.request(`/api/polls/${p.id}/votes`, { optionId: 2 }, cookie)).status, 409);
  const final = await (await f.request(`/api/polls/${p.id}`)).json();
  assert.public.equal(final.status, "closed");
  assert.public.equal(final.resultsHidden, false);
  assert.public.equal(final.totalVotes, 1);
  assert.public.equal(final.options[0].votes, 1);
});

test("organizer-first counts are private until closing and require the poll's management password", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({
    resultsVisibility: "organizer_first", selectionMode: "multiple",
    allowIfNeeded: true, allowBallotChanges: true, mapVisible: true,
  });
  const afterClose = await f.create({ resultsVisibility: "after_close" });
  const endpoint = `/api/polls/${poll.id}`;
  const cookie = await f.session(poll.id);
  const votes = { optionIds: [poll.options[0].id], ifNeededOptionIds: [poll.options[1].id] };
  const cast = await f.request(endpoint + "/votes", votes, cookie);
  assert.public.equal(cast.status, 200);
  const ballot = await f.request(endpoint + "/ballot", votes, cookie);
  assert.public.equal(ballot.status, 200);
  const getPublicDiscoveries = async () => {
    const rows = await Promise.all([
      f.request("/api/posts"),
      f.request("/api/posts/search", {}),
      f.request("/api/map/search", {}),
    ]);
    const lists = await Promise.all(rows.map(async (row) => (await row.json()).polls));
    return lists.map((list) => list.find(({ id }) => id === poll.id));
  };

  function assertCountsHidden(view) {
    assert.public.equal(view.resultsHidden, true);
    assert.public.equal(Object.hasOwn(view, "totalVotes"), false);
    for (const option of view.options ?? []) {
      assert.public.equal(Object.hasOwn(option, "votes"), false);
      assert.public.equal(Object.hasOwn(option, "ifNeededVotes"), false);
    }
  }
  const detail = await (await f.request(endpoint)).json();
  for (const view of [poll, await cast.json(), await ballot.json(), detail, ...await getPublicDiscoveries()]) {
    assertCountsHidden(view);
    assert.public.equal(Object.hasOwn(view, "organizerTally"), false);
  }

  const rejected = await f.request(endpoint + "/manage", { key: afterClose.manageKey });
  assert.public.equal(rejected.status, 403);
  assert.public.equal(Object.hasOwn(await rejected.json(), "organizerTally"), false);
  const rejectedEdit = await f.request(endpoint + "/edit", { key: afterClose.manageKey, description: "Unauthorized edit." });
  assert.public.equal(rejectedEdit.status, 403);
  assert.public.equal(Object.hasOwn(await rejectedEdit.json(), "organizerTally"), false);
  const unlocked = await f.request(endpoint + "/manage", { key: poll.manageKey }, cookie);
  assert.public.equal(unlocked.status, 200);
  assert.match(unlocked.headers.get("cache-control"), /no-store.*private/);
  const edited = await f.request(endpoint + "/edit", { key: poll.manageKey, description: "Updated instructions." });
  assert.public.equal(edited.status, 200);
  assert.match(edited.headers.get("cache-control"), /no-store.*private/);
  const expectedTally = {
    totalVotes: 1,
    options: [
      { id: poll.options[0].id, votes: 1, ifNeededVotes: 0 },
      { id: poll.options[1].id, votes: 0, ifNeededVotes: 1 },
    ],
  };
  for (const view of [await unlocked.json(), await edited.json()]) {
    assertCountsHidden(view);
    assert.deepEqual(view.organizerTally, expectedTally);
    assert.equal(view.voters, undefined);
    assert.public.equal(view.yourOptionIds, undefined);
    assert.public.equal(view.yourIfNeededOptionIds, undefined);
    assert.equal(view.manageKey, undefined);
    assert.equal(view.manageKeyHash, undefined);
  }

  const afterCloseEndpoint = `/api/polls/${afterClose.id}`;
  const afterCloseCookie = await f.session(afterClose.id);
  assert.public.equal((await f.request(afterCloseEndpoint + "/votes", { optionId: afterClose.options[0].id }, afterCloseCookie)).status, 200);
  const previouslyHidden = await f.request(afterCloseEndpoint + "/manage", { key: afterClose.manageKey });
  assert.public.equal(previouslyHidden.status, 200);
  const afterCloseOwner = await previouslyHidden.json();
  assertCountsHidden(afterCloseOwner);
  assert.public.equal(Object.hasOwn(afterCloseOwner, "organizerTally"), false);

  const close = await f.request(endpoint + "/state", { key: poll.manageKey, state: "closed" });
  assert.public.equal(close.status, 200);
  const final = await (await f.request(endpoint)).json();
  const closedOwner = await (await f.request(endpoint + "/manage", { key: poll.manageKey })).json();
  for (const view of [await close.json(), final, closedOwner, ...await getPublicDiscoveries()]) {
    assert.public.equal(Boolean(view.resultsHidden), false);
    assert.public.equal(Object.hasOwn(view, "organizerTally"), false);
    assert.public.equal(view.totalVotes, 1);
    if (view.options) {
      assert.public.equal(view.options[0].votes, 1);
      assert.public.equal(view.options[1].ifNeededVotes, 1);
    }
  }
});

test("an ordinary organizer-first tally becomes public at the scheduled deadline", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ resultsVisibility: "organizer_first", votingHours: 1 });
  const endpoint = `/api/polls/${poll.id}`;
  const cookie = await f.session(poll.id);
  assert.public.equal((await f.request(endpoint + "/votes", { optionId: poll.options[0].id }, cookie)).status, 200);
  const open = await (await f.request(endpoint + "/manage", { key: poll.manageKey })).json();
  assert.deepEqual(open.organizerTally, {
    totalVotes: 1,
    options: [
      { id: poll.options[0].id, votes: 1 },
      { id: poll.options[1].id, votes: 0 },
    ],
  });
  f.advance(60 * 60 * 1000);
  const closed = await (await f.request(endpoint)).json();
  assert.public.equal(closed.resultsHidden, false);
  assert.public.equal(closed.totalVotes, 1);
  assert.public.equal(closed.options[0].votes, 1);
  assert.public.equal(closed.organizerTally, undefined);
});

test("new poll publishers can edit, end and withdraw without changing its address", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ resultsVisibility: "after_close", mapVisible: true });
  assert.match(poll.manageKey, /^[a-f0-9]{64}$/);
  const endpoint = `/api/polls/${poll.id}`;
  const poster = `/vote/${poll.id}`;
  const { manageKey: key } = poll;
  const getPoll = async () => (await f.request(endpoint)).json();
  assert.equal((await getPoll()).manageKey, undefined);
  assert.equal((await (await f.request("/api/posts")).json()).polls[0].manageKey, undefined);
  assert.public.equal((await f.request(poster + "/manage")).status, 200);
  assert.public.equal((await f.request(endpoint + "/manage", { key: "0".repeat(64) })).status, 403);
  const unlock = await f.request(endpoint + "/manage", { key });
  assert.public.equal(unlock.status, 200);
  assert.match(unlock.headers.get("cache-control"), /no-store.*private/);
  assert.public.equal((await unlock.json()).canEditOptions, true);
  assert.public.equal((await f.request(endpoint + "/edit", { key, title: "A clearer question", options: ["First", "Second"] })).status, 200);
  const changed = await getPoll();
  assert.public.equal(changed.title, "A clearer question");
  assert.public.equal(changed.options[0].label, "First");
  assert.notEqual(changed.options[0].id, poll.options[0].id);
  assert.public.equal((await f.request(endpoint + "/edit", { key, title: "The final question" })).status, 200);
  const rewritten = await getPoll();
  assert.public.equal(rewritten.options[0].label, "First");
  assert.notEqual(rewritten.options[0].id, changed.options[0].id);
  const cookie = await f.session(poll.id);
  assert.public.equal((await f.request(endpoint + "/votes", { optionId: poll.options[0].id }, cookie)).status, 400);
  assert.public.equal((await f.request(endpoint + "/votes", { optionId: changed.options[0].id }, cookie)).status, 400);
  assert.public.equal((await f.request(endpoint + "/votes", { optionId: rewritten.options[0].id }, cookie)).status, 200);
  assert.public.equal((await f.request(endpoint + "/edit", { key, options: ["Changed", "Second"] })).status, 409);
  assert.public.equal((await f.request(endpoint + "/edit", { key, title: "Another question" })).status, 409);
  assert.public.equal((await f.request(endpoint + "/edit", { key, description: "A correction for readers." })).status, 200);
  f.advance(1000);
  const close = await f.request(endpoint + "/state", { key, state: "closed" });
  assert.public.equal(close.status, 200);
  const results = await close.json();
  assert.public.equal(results.status, "closed");
  assert.equal(results.endsAt, f.now());
  assert.equal(results.deleteAt, poll.deleteAt);
  assert.public.equal(results.totalVotes, 1);
  assert.public.equal((await f.request(endpoint + "/qr.png")).status, 200);
  for (let i = 0; i < 2; i++) {
    assert.public.equal((await f.request(endpoint + "/state", { key, state: "withdrawn" })).status, 200);
  }
  assert.public.equal((await f.request(poster)).status, 404);
  assert.public.equal((await f.request(endpoint + "/qr.png")).status, 404);
  assert.public.equal((await (await f.request("/api/posts")).json()).polls.length, 0);
  assert.public.equal((await (await f.request("/api/map/search", {})).json()).polls.length, 0);
});

test("managed posts accept validated public edits without changing private task material", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f);
  const before = (await (await f.request(`/api/tasks/${task.id}/manage`, { key: task.manageKey })).json());
  const edit = await f.request(`/api/tasks/${task.id}/edit`, {
    key: task.manageKey, description: "Updated task details.", reward: "CAD 45",
    contactPublicKey: "ignored",
  });
  assert.public.equal(edit.status, 200);
  assert.public.equal((await edit.json()).description, "Updated task details.");
  const after = await (await f.request(`/api/tasks/${task.id}/manage`, { key: task.manageKey })).json();
  assert.public.equal(after.reward, "CAD 45");
  assert.deepEqual(after.encryptedPrivateKey, before.encryptedPrivateKey);
  const create = await f.request("/api/sales", input({ pickupLocation: "Library", images: [] }));
  assert.public.equal(create.status, 201);
  const sale = await create.json();
  const salePath = `/api/sales/${sale.id}`;
  assert.public.equal((await f.request(salePath + "/edit", { key: sale.manageKey, pickupLocation: "Community center" })).status, 200);
  assert.equal((await (await f.request(salePath)).json()).pickupLocation, "Community center");
  await f.request(salePath + "/state", { key: sale.manageKey, state: "claimed" });
  assert.public.equal((await f.request(salePath + "/edit", { key: sale.manageKey, pickupLocation: "Library" })).status, 409);
});

test("giveaway pickup requests use zero-knowledge E2EE and reveal the private address only during the selected browser's hold", async (t) => {
  const f = await fixture(t);
  const address = "Private pickup details 123";
  const updatedAddress = "Updated private address 456";
  const confirmedUpdatedAddress = "Confirmed updated address 789";
  const creds = await createPickupOwnerCredentials(address);
  const pickupWindow = { startsAt: f.now() + 300000, endsAt: f.now() + 4 * 3600000 };

  // Plaintext private pickup locations, passwords, and manageKeys are rejected on pickupByRequest creation.
  assert.public.equal((await f.request("/api/sales", input({
    privatePickupLocation: address,
    pickupByRequest: true,
    pickupWindow,
  }))).status, 400);
  assert.public.equal((await f.request("/api/sales", input({
    pickupLocation: address,
    pickupByRequest: true,
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
    pickupWindow,
  }))).status, 400);
  assert.public.equal((await f.request("/api/sales", input({
    pickupByRequest: true,
    password: creds.password,
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
    pickupWindow,
  }))).status, 400);
  // Direct giveaways reject encryptedPickupLocation / authKey.
  assert.public.equal((await f.request("/api/sales", input({
    pickupLocation: "Public park",
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
  }))).status, 400);

  const posted = await f.request("/api/sales", input({
    pickupByRequest: true,
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
    pickupWindow,
  }));
  assert.public.equal(posted.status, 201);
  const sale = await posted.json();
  assert.public.equal(sale.pickupByRequest, true);
  assert.equal(sale.manageKey, undefined);
  assert.equal(sale.authKey, undefined);
  assert.equal(sale.pickupLocation, undefined);
  assert.equal(sale.encryptedPickupLocation, undefined);
  const path = `/api/sales/${sale.id}`;
  const privatePath = path + "/pickup-request";
  const manager = data => f.request(path + "/state", { key: creds.authKey, ...data });

  const first = await f.request(path);
  const firstCookie = first.headers.get("set-cookie")?.split(";")[0];
  const secondCookie = (await f.request(path)).headers.get("set-cookie")?.split(";")[0];
  assert.ok(firstCookie && secondCookie && firstCookie !== secondCookie);
  assert.match(first.headers.get("set-cookie"), /HttpOnly/i);
  for (const response of [first, await f.request(`/sale/${sale.id}`), await f.request("/api/posts"), await f.request(`/api/posts/${sale.id}/social`)]) {
    const bodyText = await response.text();
    assert.ok(!bodyText.includes(address));
    assert.ok(!bodyText.includes(creds.encryptedPickupLocation.ciphertext));
  }
  const upcoming = await (await f.request("/api/posts?pickup=upcoming")).json();
  assert.ok(upcoming.polls.every(poll => poll.id !== sale.id));
  assert.public.equal((await f.request(path + "/pickup.ics")).status, 404);

  const firstKeys = await createPickupApplicantKeyPair();
  const secondKeys = await createPickupApplicantKeyPair();
  const pickupAt = f.now() + 3600000;
  const apply = (cookie, pubKey, time = pickupAt) =>
    f.request(privatePath, { action: "request", pickupAt: time, applicantPublicKey: pubKey }, cookie);
  const get = async cookie => (await f.request(privatePath, { action: "status" }, cookie)).json();

  assert.public.equal((await apply(undefined, firstKeys.applicantPublicKey)).status, 403);
  assert.public.equal((await apply(firstCookie, firstKeys.applicantPublicKey, f.now())).status, 400);
  assert.public.equal((await apply(firstCookie, firstKeys.applicantPublicKey, f.now() + 60000)).status, 400);
  assert.public.equal((await apply(firstCookie, undefined)).status, 400);
  assert.public.equal((await apply(firstCookie, "not-a-key")).status, 400);

  const application = await (await apply(firstCookie, firstKeys.applicantPublicKey)).json();
  assert.public.equal(application.state, "pending");
  assert.equal(application.pickupLocation, undefined);
  assert.equal(application.encryptedPickupLocation, undefined);
  assert.equal((await (await apply(firstCookie, firstKeys.applicantPublicKey)).json()).requestId, application.requestId);
  const other = await (await apply(secondCookie, secondKeys.applicantPublicKey, pickupAt + 1800000)).json();
  assert.public.equal(other.state, "pending");
  assert.notEqual(other.requestId, application.requestId);

  // Plaintext privatePickupLocation is rejected on edit; raw password cannot authenticate.
  assert.public.equal((await f.request(path + "/edit", { key: creds.authKey, privatePickupLocation: updatedAddress })).status, 400);
  assert.public.equal((await f.request(path + "/manage", { key: creds.password })).status, 403);

  // Owner updates private pickup location while unconfirmed.
  const updatedOwnerCipher = await encryptOwnerPickupLocation(creds.password, creds.authKey, updatedAddress);
  const edited = await f.request(path + "/edit", { key: creds.authKey, encryptedPickupLocation: updatedOwnerCipher });
  assert.public.equal(edited.status, 200);
  const editedJson = await edited.json();
  assert.equal(editedJson.pickupLocation, undefined);
  assert.equal(
    await decryptOwnerPickupLocation(creds.password, creds.authKey, editedJson.encryptedPickupLocation),
    updatedAddress,
  );

  const owner = await (await f.request(path + "/manage", { key: creds.authKey })).json();
  assert.equal(owner.pickupLocation, undefined);
  assert.equal(
    await decryptOwnerPickupLocation(creds.password, creds.authKey, owner.encryptedPickupLocation),
    updatedAddress,
  );
  assert.deepEqual(owner.pickupRequests.map(request => request.id), [application.requestId, other.requestId]);
  assert.deepEqual(
    owner.pickupRequests.map(request => request.applicantPublicKey),
    [firstKeys.applicantPublicKey, secondKeys.applicantPublicKey],
  );
  assert.ok(!JSON.stringify(owner).includes(firstCookie.split("=")[1]));

  // Confirming without a valid encryptedPickupGrant is rejected.
  assert.public.equal((await manager({ state: "reserved", requestId: application.requestId })).status, 400);

  // Concurrent confirmation race: only one succeeds.
  const grant1 = await encryptPickupLocationForApplicant(
    firstKeys.applicantPublicKey,
    updatedAddress,
    `${sale.id}:${application.requestId}`,
  );
  const grant2 = await encryptPickupLocationForApplicant(
    secondKeys.applicantPublicKey,
    updatedAddress,
    `${sale.id}:${other.requestId}`,
  );
  const attempts = await Promise.all([
    manager({ state: "reserved", requestId: application.requestId, encryptedPickupGrant: grant1 }),
    manager({ state: "reserved", requestId: other.requestId, encryptedPickupGrant: grant2 }),
  ]);
  assert.public.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  const firstWon = attempts[0].ok;
  const winner = firstWon
    ? { cookie: firstCookie, keys: firstKeys, requestId: application.requestId }
    : { cookie: secondCookie, keys: secondKeys, requestId: other.requestId };
  const loser = firstWon
    ? { cookie: secondCookie, keys: secondKeys, requestId: other.requestId }
    : { cookie: firstCookie, keys: firstKeys, requestId: application.requestId };

  const accepted = await get(winner.cookie);
  assert.public.equal(accepted.state, "accepted");
  assert.equal(accepted.pickupLocation, undefined);
  assert.equal(accepted.applicantPublicKey, winner.keys.applicantPublicKey);
  assert.equal(
    await decryptPickupLocationForApplicant(
      winner.keys.privateKeyBundle,
      accepted.applicantPublicKey,
      accepted.encryptedPickupLocation,
      `${sale.id}:${accepted.requestId}`,
    ),
    updatedAddress,
  );
  // Loser cannot decrypt winner's grant and does not receive any grant.
  await assert.rejects(
    decryptPickupLocationForApplicant(
      loser.keys.privateKeyBundle,
      accepted.applicantPublicKey,
      accepted.encryptedPickupLocation,
      `${sale.id}:${accepted.requestId}`,
    ),
  );
  assert.equal((await get(loser.cookie)).encryptedPickupLocation, undefined);
  assert.equal((await get(loser.cookie)).pickupLocation, undefined);
  assert.equal((await (await f.request(path, undefined, winner.cookie)).json()).pickupLocation, undefined);

  // Editing private pickup location while a request is confirmed requires a matching re-encrypted grant.
  const confirmedOwnerCipher = await encryptOwnerPickupLocation(creds.password, creds.authKey, confirmedUpdatedAddress);
  assert.public.equal((await f.request(path + "/edit", {
    key: creds.authKey,
    encryptedPickupLocation: confirmedOwnerCipher,
  })).status, 409);
  const confirmedGrant = await encryptPickupLocationForApplicant(
    winner.keys.applicantPublicKey,
    confirmedUpdatedAddress,
    `${sale.id}:${winner.requestId}`,
  );
  assert.public.equal((await f.request(path + "/edit", {
    key: creds.authKey,
    encryptedPickupLocation: confirmedOwnerCipher,
    encryptedPickupGrant: confirmedGrant,
    selectedPickupRequestId: loser.requestId,
  })).status, 409);
  const confirmedEdit = await f.request(path + "/edit", {
    key: creds.authKey,
    encryptedPickupLocation: confirmedOwnerCipher,
    encryptedPickupGrant: confirmedGrant,
    selectedPickupRequestId: winner.requestId,
  });
  assert.public.equal(confirmedEdit.status, 200);
  const acceptedAfterEdit = await get(winner.cookie);
  assert.public.equal(acceptedAfterEdit.state, "accepted");
  assert.equal(
    await decryptPickupLocationForApplicant(
      winner.keys.privateKeyBundle,
      acceptedAfterEdit.applicantPublicKey,
      acceptedAfterEdit.encryptedPickupLocation,
      `${sale.id}:${acceptedAfterEdit.requestId}`,
    ),
    confirmedUpdatedAddress,
  );

  // Raw storage on disk must NEVER contain any plaintext private pickup address.
  const rawText = await readFile(join(f.directory, `${sale.id}.json`), "utf8");
  for (const secret of [address, updatedAddress, confirmedUpdatedAddress, creds.password]) {
    assert.ok(!rawText.includes(secret), `Disk storage leaked ${secret}`);
  }
  const raw = JSON.parse(rawText);
  assert.equal(raw.pickupLocation, undefined);
  assert.equal(raw.encryptedPickupLocation, undefined);
  assert.equal(raw.replyAuthors.pickup.location, undefined);
  assert.ok(raw.replyAuthors.pickup.encryptedLocation);
  assert.ok(raw.replyAuthors.pickup.encryptedGrant);

  assert.public.equal((await f.request(path + "/manage", { key: "a".repeat(64) })).status, 403);

  // Winner cancels -> clears encryptedGrant.
  assert.public.equal((await f.request(privatePath, { action: "cancel" }, winner.cookie)).status, 200);
  assert.equal((await get(winner.cookie)).state, "none");
  const afterCancel = JSON.parse(await readFile(join(f.directory, `${sale.id}.json`), "utf8"));
  assert.equal(afterCancel.replyAuthors.pickup.encryptedGrant, undefined);

  // Confirm loser, then release -> clears encryptedGrant.
  const loserGrant = await encryptPickupLocationForApplicant(
    loser.keys.applicantPublicKey,
    confirmedUpdatedAddress,
    `${sale.id}:${loser.requestId}`,
  );
  assert.public.equal((await manager({ state: "reserved", requestId: loser.requestId, encryptedPickupGrant: loserGrant })).status, 200);
  const loserAccepted = await get(loser.cookie);
  assert.equal(
    await decryptPickupLocationForApplicant(
      loser.keys.privateKeyBundle,
      loserAccepted.applicantPublicKey,
      loserAccepted.encryptedPickupLocation,
      `${sale.id}:${loserAccepted.requestId}`,
    ),
    confirmedUpdatedAddress,
  );
  assert.public.equal((await manager({ state: "open" })).status, 200);
  assert.equal((await get(loser.cookie)).state, "none");
  const afterRelease = JSON.parse(await readFile(join(f.directory, `${sale.id}.json`), "utf8"));
  assert.equal(afterRelease.replyAuthors.pickup.encryptedGrant, undefined);

  // Re-apply as loser, confirm, and let hold expire naturally.
  const loserReapply = await (await apply(loser.cookie, loser.keys.applicantPublicKey, pickupAt + 1800000)).json();
  const loserGrant2 = await encryptPickupLocationForApplicant(
    loser.keys.applicantPublicKey,
    confirmedUpdatedAddress,
    `${sale.id}:${loserReapply.requestId}`,
  );
  assert.public.equal((await manager({ state: "reserved", requestId: loserReapply.requestId, encryptedPickupGrant: loserGrant2 })).status, 200);
  f.advance(3 * 3600000);
  assert.equal((await get(loser.cookie)).state, "none");
  assert.public.equal((await (await f.request(path)).json()).saleState, "open");

  // Claiming removes owner ciphertext, requests, and grant from storage.
  assert.public.equal((await manager({ state: "claimed" })).status, 200);
  const afterClaim = JSON.parse(await readFile(join(f.directory, `${sale.id}.json`), "utf8"));
  assert.deepEqual(afterClaim.replyAuthors.pickup.requests, []);
  assert.equal(afterClaim.replyAuthors.pickup.encryptedGrant, undefined);
  assert.equal(afterClaim.replyAuthors.pickup.encryptedLocation, undefined);
});

test("SQLite storage never persists plaintext private pickup locations for pickupByRequest giveaways", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-sqlite-pickup-"));
  let now = Date.UTC(2026, 9, 26, 12);
  const store = new SQLiteStore(directory, { clock: () => now });
  await store.init();
  const server = createApp(store, { origin, createLimit: 1000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const req = (path, data, cookie) =>
    fetch(url + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        ...(data === undefined ? {} : { origin, "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });

  const secretAddress = "ZeroKnowledgeSecretAddress-998877";
  const creds = await createPickupOwnerCredentials(secretAddress);
  const created = await req("/api/sales", input({
    pickupByRequest: true,
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
  }));
  assert.public.equal(created.status, 201);
  const sale = await created.json();
  const cookie = (await req(`/api/sales/${sale.id}`)).headers.get("set-cookie")?.split(";")[0];
  const applicant = await createPickupApplicantKeyPair();
  const applied = await (await req(`/api/sales/${sale.id}/pickup-request`, {
    action: "request",
    pickupAt: now + 3600000,
    applicantPublicKey: applicant.applicantPublicKey,
  }, cookie)).json();
  const grant = await encryptPickupLocationForApplicant(
    applicant.applicantPublicKey,
    secretAddress,
    `${sale.id}:${applied.requestId}`,
  );
  assert.public.equal((await req(`/api/sales/${sale.id}/state`, {
    key: creds.authKey,
    state: "reserved",
    requestId: applied.requestId,
    encryptedPickupGrant: grant,
  })).status, 200);
  const accepted = await (await req(`/api/sales/${sale.id}/pickup-request`, { action: "status" }, cookie)).json();
  assert.equal(
    await decryptPickupLocationForApplicant(
      applicant.privateKeyBundle,
      accepted.applicantPublicKey,
      accepted.encryptedPickupLocation,
      `${sale.id}:${accepted.requestId}`,
    ),
    secretAddress,
  );

  // Inspect raw SQLite file bytes directly to confirm zero plaintext leakage.
  const sqliteBytes = await readFile(join(directory, "scaletag.sqlite"));
  assert.equal(sqliteBytes.includes(Buffer.from(secretAddress)), false);
  assert.equal(sqliteBytes.includes(Buffer.from(creds.password)), false);
});

test("editing a pickupByRequest giveaway pickupWindow drops out-of-window pending requests and lets visitors re-apply", async (t) => {
  const f = await fixture(t);
  const creds = await createPickupOwnerCredentials("Private porch 456");
  const posted = await f.request("/api/sales", input({
    pickupByRequest: true,
    authKey: creds.authKey,
    encryptedPickupLocation: creds.encryptedPickupLocation,
    pickupWindow: { startsAt: f.now() + 300000, endsAt: f.now() + 2 * 3600000 },
  }));
  assert.public.equal(posted.status, 201);
  const sale = await posted.json();
  const path = `/api/sales/${sale.id}`;
  const privatePath = path + "/pickup-request";
  const cookie = (await f.request(path)).headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const firstPickupAt = f.now() + 1800000;
  const applicant1 = await createPickupApplicantKeyPair();
  const requested = await (await f.request(privatePath, {
    action: "request",
    pickupAt: firstPickupAt,
    applicantPublicKey: applicant1.applicantPublicKey,
  }, cookie)).json();
  assert.public.equal(requested.state, "pending");
  const updatedWindow = { startsAt: f.now() + 3 * 3600000, endsAt: f.now() + 5 * 3600000 };
  const edited = await f.request(path + "/edit", { key: creds.authKey, pickupWindow: updatedWindow });
  assert.public.equal(edited.status, 200);
  const managed = await (await f.request(path + "/manage", { key: creds.authKey })).json();
  assert.public.deepEqual(managed.pickupRequests, []);
  const statusAfterEdit = await (await f.request(privatePath, { action: "status" }, cookie)).json();
  assert.public.equal(statusAfterEdit.state, "none");
  const nextPickupAt = f.now() + 4 * 3600000;
  const applicant2 = await createPickupApplicantKeyPair();
  const reapplied = await (await f.request(privatePath, {
    action: "request",
    pickupAt: nextPickupAt,
    applicantPublicKey: applicant2.applicantPublicKey,
  }, cookie)).json();
  assert.public.equal(reapplied.state, "pending");
  assert.equal(reapplied.pickupAt, nextPickupAt);
});

test("30-day deletion removes JSON, list entry, original page, QR and crash leftovers", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  const b = await f.create();
  await writeFile(join(f.directory, `.${p.id}.json.tmp`), "{}");
  f.advance(30 * DAY);
  assert.public.equal((await (await f.request("/api/polls")).json()).polls.length, 0);
  assert.public.equal((await f.request(`/vote/${p.id}`)).status, 404);
  assert.public.equal((await f.request(`/api/polls/${p.id}/qr.png`)).status, 404);
  assert.public.equal((await f.request(`/api/polls/${p.id}`)).status, 404);
  await f.store.sweep();
  assert.public.deepEqual(await readdir(f.directory), []);
  assert.public.equal((await f.request(`/api/polls/${b.id}`)).status, 404);
});

test("startup clears expired records and abandoned atomic-write files", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  await writeFile(join(f.directory, `.${p.id}.json.tmp`), "{}");
  f.advance(30 * DAY);
  const fresh = new PollStore(f.directory, { clock: f.now });
  await fresh.init();
  assert.public.equal(fresh.list().polls.length, 0);
  assert.public.deepEqual(await readdir(f.directory), []);
});

test("PostList sorts newest first; nearby defaults to an approximate 100 km; coordinates stay private", async (t) => {
  const f = await fixture(t);
  const base = { latitude: 0, longitude: 0 };
  const latitude = (km) => ((km / 6371.0088) * 180) / Math.PI;
  const a = await f.create({ location: base, title: "Oldest" });
  f.advance(1000);
  const b = await f.create({
    location: { latitude: latitude(99), longitude: 0 },
    title: "Within",
  });
  f.advance(1000);
  const c = await f.create({
    location: { latitude: latitude(101), longitude: 0 },
    title: "Outside",
  });
  assert.deepEqual(
    (await (await f.request("/api/polls")).json()).polls.map((p) => p.id),
    [c.id, b.id, a.id],
  );
  const nearby = await (
    await f.request("/api/polls/search", { location: base })
  ).json();
  assert.deepEqual(
    nearby.polls.map((p) => p.id),
    [b.id, a.id],
  );
  assert.ok(nearby.polls.every((p) => !("location" in p) && !("voters" in p)));
  assert.public.equal(distanceKm(base, base), 0);
  assert.ok(
    distanceKm(
      { latitude: 0, longitude: 179.9 },
      { latitude: 0, longitude: -179.9 },
    ) < 25,
  );
});

test("nearby radius and nearest sort use coarse locations and paginate without duplicates", async (t) => {
  const f = await fixture(t);
  const location = { latitude: 0, longitude: 0 };
  const near = await f.create({ title: "Closest", location });
  f.advance(1000);
  const next = await f.create({ title: "Next closest", location: { latitude: 0, longitude: 0.01 } });
  const middle = [];
  for (let i = 0; i < 21; i++) {
    f.advance(1000);
    middle.push((await f.create({
      title: `Same grid ${i}`,
      location: { latitude: 0.0149, longitude: 0.0149 },
      mapVisible: true,
    })).id);
  }
  f.advance(1000);
  const far = await f.create({ title: "Further", location: { latitude: 0.06, longitude: 0 }, mapVisible: true });
  const search = { location, radiusKm: 2, sort: "nearest" };
  const first = await (await f.request("/api/posts/search", search)).json();
  assert.public.equal(first.polls.length, 20);
  const second = await (await f.request("/api/posts/search", { ...search, cursor: first.nextCursor })).json();
  const all = [...first.polls, ...second.polls];
  assert.deepEqual(all.map(p => p.id), [near.id, next.id, ...middle.slice().reverse()]);
  assert.public.equal(second.nextCursor, null);
  assert.ok(all.every(p => !("location" in p) && !("distance" in p)));

  const newest = await (await f.request("/api/posts/search", { location, radiusKm: 10 })).json();
  assert.equal(newest.polls[0].id, far.id);
  const map = await (await f.request("/api/map/search", search)).json();
  assert.deepEqual(map.polls.map(p => p.id), middle.slice().reverse());
  assert.ok(map.polls.every(p => p.position[0] === 0.01 && p.position[1] === 0.01));
  for (const invalid of [{ location, radiusKm: 20 }, { sort: "nearest" }]) {
    assert.public.equal((await f.request("/api/posts/search", invalid)).status, 400);
    assert.public.equal((await f.request("/api/map/search", invalid)).status, 400);
  }
});

test("pagination has no duplicates at equal timestamps and rejects malformed cursors", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 25; i++) await f.create({ title: `Question ${i}` });
  const first = await (await f.request("/api/polls")).json();
  assert.public.equal(first.polls.length, 20);
  const second = await (
    await f.request("/api/polls/search", { cursor: first.nextCursor })
  ).json();
  assert.public.equal(second.polls.length, 5);
  assert.public.equal(
    new Set([...first.polls, ...second.polls].map((p) => p.id)).size,
    25,
  );
  assert.public.equal(second.nextCursor, null);
  assert.public.equal(
    (await f.request("/api/polls/search", { cursor: "not-a-cursor" })).status,
    400,
  );
});

test("origin enforcement, payload limits, cache policy and data path isolation", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  assert.public.equal(
    (
      await f.request("/api/polls", input(), undefined, {
        origin: "https://evil.example",
      })
    ).status,
    403,
  );
  assert.public.equal(
    (await f.request("/api/polls", input(), undefined, { origin: "" })).status,
    403,
  );
  assert.public.equal(
    (await f.request("/api/polls", input({ description: "x".repeat(30000) })))
      .status,
    400,
  );
  assert.public.equal(
    (await f.request("/api/polls", input({ images: ["x".repeat(4300000)] })))
      .status,
    413,
  );
  assert.public.equal(
    (await f.request("/api/polls/search", { padding: "x".repeat(30000) }))
      .status,
    413,
  );
  for (const path of [`/data/${p.id}.json`, "/.env", "/src/app.js"])
    assert.public.equal((await f.request(path)).status, 404);
  const page = await f.request("/");
  assert.match(
    page.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  assert.public.equal(page.headers.get("cache-control"), "no-store, max-age=0");
});

test("QR download is a PNG with a safe filename", async (t) => {
  const f = await fixture(t);
  const p = await f.create();
  const r = await f.request(`/api/polls/${p.id}/qr.png?download=1`);
  assert.public.equal(r.headers.get("content-type"), "image/png");
  assert.match(
    r.headers.get("content-disposition"),
    /attachment; filename="ScaleTag-[a-f0-9]+.png"/,
  );
  assert.public.equal(
    Buffer.from(await r.arrayBuffer())
      .subarray(0, 8)
      .toString("hex"),
    "89504e470d0a1a0a",
  );
});

test("anonymous global creation limit caps resource usage without collecting IPs", async (t) => {
  const f = await fixture(t, { createLimit: 2 });
  await f.create();
  await f.create();
  assert.public.equal((await f.request("/api/polls", input())).status, 429);
  f.advance(60000);
  await f.create();
});

test("capacity limits reject extra data without changing existing vote totals", async (t) => {
  const f = await fixture(t, { maxPolls: 1, maxVotes: 1 });
  const p = await f.create();
  assert.public.equal((await f.request("/api/polls", input())).status, 503);
  const a = await f.session(p.id),
    b = await f.session(p.id);
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: 1 }, a)).status,
    200,
  );
  assert.public.equal(
    (await f.request(`/api/polls/${p.id}/votes`, { optionId: 2 }, b)).status,
    503,
  );
  assert.public.equal((await f.store.get(p.id)).totalVotes, 1);
});

test("validation preserves plain text, never interprets HTML or mutable lifecycle fields", () => {
  const data = pollInput(
    input({
      title: "<img src=x onerror=alert(1)>",
      description: "<script>alert(1)</script>",
      endsAt: 0,
    }),
  );
  assert.public.equal(data.title, "<img src=x onerror=alert(1)>");
  assert.public.equal(data.endsAt, undefined);
});

test("low disk reserve rejects writes without creating partial poll records", async (t) => {
  const f = await fixture(t, { diskReserveBytes: Number.MAX_SAFE_INTEGER });
  assert.public.equal((await f.request("/api/polls", input())).status, 503);
  assert.public.equal(f.store.index.size, 0);
  assert.public.deepEqual(await readdir(f.directory), []);
});

test("map publishes only opted-in coarse locations; search stays private and expires on time", async (t) => {
  const f = await fixture(t);
  const legacy = await f.create();
  const exact = { latitude: 43.653256, longitude: -79.383289 };
  const mapped = await f.create({
    location: exact,
    mapVisible: true,
    title: "Mapped poll",
  });
  const distant = await f.create({
    mapVisible: true,
    location: { latitude: 49.2827, longitude: -123.1207 },
  });
  const response = await f.request("/api/map/search", { status: "all" });
  assert.public.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  const data = await response.json();
  assert.public.equal(data.total, 2);
  assert.ok(!data.polls.some((p) => p.id === legacy.id));
  const pin = data.polls.find((p) => p.id === mapped.id);
  assert.public.deepEqual(pin.position, [-79.38, 43.65]);
  assert.deepEqual(
    Object.keys(pin).sort(),
    [
      "id",
      "title",
      "totalVotes",
      "createdAt",
      "endsAt",
      "deleteAt",
      "status",
      "position",
      "type",
    ].sort(),
  );
  assert.ok(!JSON.stringify(data).includes("43.653256"));
  const nearby = await (
    await f.request("/api/map/search", { location: exact })
  ).json();
  assert.deepEqual(
    nearby.polls.map((p) => p.id),
    [mapped.id],
  );
  const disk = JSON.parse(
    await readFile(join(f.directory, mapped.id + ".json"), "utf8"),
  );
  assert.deepEqual(disk.location, exact);
  assert.public.equal(disk.mapVisible, true);
  const reopened = new PollStore(f.directory, { clock: f.now });
  await reopened.init();
  assert.public.equal(reopened.map().total, 2);
  assert.public.equal(
    (await f.request("/api/map/search", { status: "nope" })).status,
    400,
  );
  assert.public.equal(
    (
      await f.request("/api/map/search", {
        location: { latitude: 91, longitude: 0 },
      })
    ).status,
    400,
  );
  assert.public.equal(
    (
      await f.request("/api/map/search", {}, undefined, {
        origin: "https://other.test",
      })
    ).status,
    403,
  );
  f.advance(7 * DAY);
  assert.public.equal(
    (await (await f.request("/api/map/search", { status: "open" })).json())
      .total,
    0,
  );
  assert.public.equal(
    (await (await f.request("/api/map/search", { status: "closed" })).json())
      .total,
    2,
  );
  f.advance(23 * DAY);
  assert.public.equal(
    (await (await f.request("/api/map/search", {})).json()).total,
    0,
  );
  assert.public.equal((await f.request(`/api/polls/${distant.id}`)).status, 404);
});

test("map radius uses the same coarse grid as pins and caps the polar payload", async (t) => {
  const f = await fixture(t);
  const make = (id, location, createdAt = f.now()) => ({
    id: id.toString(16).padStart(24, "0"),
    title: "Pin",
    mapVisible: true,
    location,
    createdAt,
    endsAt: f.now() + 7 * DAY,
    deleteAt: f.now() + 30 * DAY,
    totalVotes: 0,
  });
  const latitude = (km) => ((km / 6371.0088) * 180) / Math.PI;
  f.store.index.set(
    "inside",
    make(1, { latitude: latitude(99.99), longitude: 0 }),
  );
  f.store.index.set(
    "outside",
    make(2, { latitude: latitude(100.01), longitude: 0 }),
  );
  f.store.index.set(
    "clearly-inside",
    make(3, { latitude: latitude(99.3), longitude: 0 }),
  );
  // The two GPS positions straddling 100 km share a grid cell just outside the radius.
  assert.deepEqual(
    f.store
      .map({ location: { latitude: 0, longitude: 0 } })
      .polls.map((p) => p.id),
    [make(3, {}).id],
  );
  for (let n = 4; n <= 1105; n++)
    f.store.index.set(
      String(n),
      make(n, { latitude: 90, longitude: 180 }, f.now() + n),
    );
  const data = f.store.map();
  assert.public.equal(data.total, 1105);
  assert.public.equal(data.polls.length, 1000);
  assert.equal(data.polls[0].id, make(1105, {}).id);
  assert.public.deepEqual(data.polls[0].position, [180, 90]);
});

test("map library is pinned and served locally without exposing dependency directories", async (t) => {
  const f = await fixture(t);
  for (const name of [
    "maplibre-gl.mjs",
    "maplibre-gl-worker.mjs",
    "maplibre-gl.css",
  ]) {
    const r = await f.request(`/vendor/maplibre/6.16.0/${name}`);
    assert.public.equal(r.status, 200);
    assert.public.match(r.headers.get("cache-control"), /must-revalidate/);
    assert.match(
      r.headers.get("content-security-policy"),
      /connect-src 'self' https:\/\/tiles.openfreemap.org;/,
    );
  }
  assert.public.equal(
    (await f.request("/vendor/maplibre/6.16.0/package.json")).status,
    404,
  );
  assert.public.equal(
    (await f.request("/node_modules/maplibre-gl/package.json")).status,
    404,
  );
});

const taskBody = (extra = {}) => ({
  title: "Help with a local garden",
  description: "Move a few planters.",
  reward: "CAD 30",
  location: { latitude: 43.6532, longitude: -79.3832 },
  mapVisible: true,
  retentionAccepted: true,
  ...extra,
});
async function createTask(f, extra) {
  const creds = await createTaskCredentials();
  const { authKey, contactPublicKey, encryptedPrivateKey, password } = creds;
  const r = await f.request("/api/tasks", taskBody({ ...extra, authKey, contactPublicKey, encryptedPrivateKey }));
  assert.public.equal(r.status, 201, await r.clone().text());
  const task = await r.json();
  return { ...task, manageKey: authKey, password };
}
async function socialSession(f, id) {
  const r = await f.request(`/api/posts/${id}/social`);
  assert.public.equal(r.status, 200);
  return {
    cookie: r.headers.get("set-cookie").split(";")[0],
    header: r.headers.get("set-cookie"),
    data: await r.json(),
  };
}
async function replyBody(task, extra = {}) {
  const { name = "Neighbour", message = "I can help on Saturday.", email = "helper@example.com", phone = "", privacyAccepted, ...rest } = extra;
  const validPhone = !phone || (/^[+0-9(). #x-]+$/i.test(phone) && phone.replace(/\D/g, "").length >= 5 && phone.replace(/\D/g, "").length <= 20);
  const validEmail = !email || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email);
  const encryptedContact = (phone || email) && validPhone && validEmail
    ? await encryptReplyContact(task.contactPublicKey, {phone, email}, task.id)
    : {};
  return { name, message, encryptedContact, privacyAccepted: Object.hasOwn(extra, "privacyAccepted") ? privacyAccepted : true, ...rest };
}

test("a task deadline closes replies without removing the task and the publisher can reschedule", async t => {
  const f = await fixture(t);
  const taskDueAt = f.now() + 120000;
  const task = await createTask(f, { title: "Help tomorrow morning", taskDueAt });
  const path = `/api/tasks/${task.id}`;
  const post = `/api/posts/${task.id}`;
  const { cookie } = await socialSession(f, task.id);
  assert.equal(task.taskDueAt, taskDueAt);
  assert.equal(task.endsAt, taskDueAt);
  assert.equal(task.deleteAt, f.now() + 30 * DAY);
  const body = await replyBody(task);
  assert.public.equal((await f.request(post + "/replies", body, cookie)).status, 201);
  f.advance(120000);
  const after = await (await f.request(path)).json();
  assert.public.equal(after.status, "closed");
  assert.equal(after.taskDueAt, taskDueAt);
  assert.public.equal((await f.request(post + "/replies", body, cookie)).status, 409);
  const publicSocial = await (await f.request(post + "/social")).json();
  assert.equal(publicSocial.taskDueAt, taskDueAt);
  assert.equal(publicSocial.replies.length, 1);
  const active = await (await f.request("/api/posts/search", { type: "task", status: "open" })).json();
  assert.ok(active.polls.every(item => item.id !== task.id));
  assert.public.equal((await f.request(path + "/edit", { key: task.manageKey, taskDueAt: f.now() - 1000 })).status, 400);
  const edit = await f.request(path + "/edit", { key: task.manageKey, taskDueAt: f.now() + 180000 });
  assert.public.equal(edit.status, 200);
  assert.public.equal((await edit.json()).status, "open");
  assert.public.equal((await f.request(post + "/replies", body, cookie)).status, 201);
  const clear = await f.request(path + "/edit", { key: task.manageKey, taskDueAt: null });
  assert.public.equal(clear.status, 200);
  const reopened = await clear.json();
  assert.public.equal(reopened.taskDueAt, undefined);
  assert.equal(reopened.endsAt, task.deleteAt);
});

test("lost notices accept private leads without requiring contact details", async t => {
  const f = await fixture(t);
  const lost = await createTask(f, { taskKind: "lost", title: "Lost a blue umbrella", reward: undefined });
  const path = `/api/tasks/${lost.id}`;
  const social = `/api/posts/${lost.id}`;
  const proof = "There is a blue umbrella under the library bench.";
  const payload = await encryptReplyContact(lost.contactPublicKey, { proof }, lost.id);
  const claim = { encryptedContact: payload, privateClaim: true, privacyAccepted: true };
  const { cookie } = await socialSession(f, lost.id);
  assert.public.equal((await f.request(social + "/replies", { ...claim, proof }, cookie)).status, 400);
  assert.public.equal((await f.request(social + "/replies", await replyBody(lost), cookie)).status, 400);
  const delivered = await f.request(social + "/replies", claim, cookie);
  assert.public.equal(delivered.status, 201);
  const result = await delivered.json();
  assert.deepEqual(result.replies, []);
  assert.equal(result.createdReplyId, undefined);
  const publicSocial = await (await f.request(social + "/social")).text();
  assert.ok(!publicSocial.includes(proof) && !publicSocial.includes(payload.ciphertext));
  for (const endpoint of ["/api/posts/search", "/api/map/search"]) {
    const listing = await f.request(endpoint, { type: "lost" });
    assert.public.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).polls.map(post => post.id), [lost.id]);
  }
  const managed = await (await f.request(path + "/manage", { authKey: lost.manageKey })).json();
  const [decoded] = await decryptReplyContacts(lost.password, managed, lost.id);
  assert.equal(decoded.proof, proof);
  assert.equal(decoded.email, undefined);
  assert.public.equal((await f.request(path + "/state", { authKey: lost.manageKey, state: "completed" })).status, 200);
  assert.public.equal((await f.request(social + "/replies", claim, cookie)).status, 409);
});

test("found items appear in their own filter and ownership details are private to the finder", async t => {
  const f = await fixture(t);
  await createTask(f);
  const found = await createTask(f, { taskKind: "found", title: "Found a keyring near the park", reward: undefined });
  const taskPath = `/api/tasks/${found.id}`;
  const postPath = `/api/posts/${found.id}`;
  const proof = "There are three keys and a blue tag with a number.";
  const email = "claimant@example.com";
  const encryptedContact = await encryptReplyContact(found.contactPublicKey, { email, proof }, found.id);
  const claim = { encryptedContact, privateClaim: true, privacyAccepted: true };
  const { cookie } = await socialSession(f, found.id);
  assert.public.equal((await f.request(postPath + "/replies", { ...claim, proof }, cookie)).status, 400);
  assert.public.equal((await f.request(postPath + "/replies", await replyBody(found), cookie)).status, 400);
  const submitted = await f.request(postPath + "/replies", claim, cookie);
  assert.public.equal(submitted.status, 201);
  const result = await submitted.json();
  assert.equal(result.createdReplyId, undefined);
  assert.deepEqual(result.replies, []);
  for (const path of [taskPath, postPath + "/social"]) {
    const body = await (await f.request(path)).text();
    assert.ok(!body.includes(email) && !body.includes(proof) && !body.includes(encryptedContact.ciphertext));
  }
  const listing = await f.request("/api/posts/search", { type: "found" });
  assert.public.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).polls.map(post => post.id), [found.id]);
  const second = await socialSession(f, found.id);
  const incomplete = await encryptReplyContact(found.contactPublicKey, { email }, found.id);
  assert.public.equal((await f.request(postPath + "/replies", { ...claim, encryptedContact: incomplete }, second.cookie)).status, 201);
  const managed = await (await f.request(taskPath + "/manage", { authKey: found.manageKey })).json();
  const [decoded, unreadable] = await decryptReplyContacts(found.password, managed, found.id);
  assert.equal(decoded.email, email);
  assert.equal(decoded.proof, proof);
  assert.public.equal(unreadable.unreadable, true);
  assert.public.equal((await f.request(taskPath + "/state", { authKey: found.manageKey, state: "completed" })).status, 200);
  assert.public.equal((await f.request(postPath + "/replies", claim, cookie)).status, 409);
});

test("wanted posts have their own discovery filter and accept encrypted donor replies without a reward", async t => {
  const f = await fixture(t);
  const normal = await createTask(f);
  const wanted = await createTask(f, { taskKind: "wanted", title: "Seeking moving boxes", reward: undefined });
  const path = `/api/tasks/${wanted.id}`;
  assert.public.equal(wanted.taskKind, "wanted");
  assert.public.equal(wanted.reward, undefined);
  assert.public.equal((await f.request(path + "/edit", { authKey: wanted.manageKey, reward: "CAD 50" })).status, 400);
  for (const endpoint of ["/api/posts/search", "/api/map/search"]) {
    for (const [type, expected] of [["wanted", wanted.id], ["task", normal.id]]) {
      const response = await f.request(endpoint, { type, location: input().location });
      assert.public.equal(response.status, 200);
      assert.deepEqual((await response.json()).polls.map(item => item.id), [expected]);
    }
  }
  const { cookie } = await socialSession(f, wanted.id);
  const socialPath = `/api/posts/${wanted.id}/replies`;
  const offer = await replyBody(wanted, { message: "I can give you four boxes." });
  const reply = await f.request(socialPath, offer, cookie);
  assert.public.equal(reply.status, 201);
  const publicReply = await reply.json();
  assert.equal(publicReply.replies[0].encryptedContact, undefined);
  const managed = await (await f.request(path + "/manage", { authKey: wanted.manageKey })).json();
  assert.public.equal(managed.taskKind, "wanted");
  assert.deepEqual(managed.replies[0].encryptedContact, offer.encryptedContact);
  const closed = await f.request(path + "/state", { authKey: wanted.manageKey, state: "completed" });
  assert.public.equal(closed.status, 200);
  assert.public.equal((await f.request(socialPath, offer, cookie)).status, 409);
});
const CONTACT_STRINGS = [
  "helper@example.com",
  "both@example.com",
  "+1 (416) 555-0123",
  "416-555-0124",
  // JSON keys; error messages may mention the words, never these keys.
  '"phone"',
  '"email"',
];
function assertNoContacts(text, label) {
  for (const value of CONTACT_STRINGS)
    assert.ok(!text.includes(value), `${label} leaked ${value}`);
}
// Hoisted so the reply-privacy tests below can use them before the
// management-link section defines its own helpers.
function manageRequest(f, id, body, headers) {
  return f.request(`/api/tasks/${id}/manage`, body, undefined, headers);
}
function stateRequest(f, id, body, headers) {
  return f.request(`/api/tasks/${id}/state`, body, undefined, headers);
}

test("task managers privately choose one reply and can reopen applications", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f);
  const path = `/api/posts/${task.id}`;
  const assignment = `/api/tasks/${task.id}/assignment`;
  for (const [name, message] of [["Avery", "I can help on Saturday."], ["Sam", "I can help on Sunday."]]) {
    const { cookie } = await socialSession(f, task.id);
    assert.public.equal((await f.request(`${path}/replies`, await replyBody(task, { name, message }), cookie)).status, 201);
  }
  const candidates = (await (await manageRequest(f, task.id, { authKey: task.manageKey })).json()).replies;
  assert.public.equal((await f.request(assignment, { authKey: "a".repeat(64), replyId: candidates[0].id })).status, 403);
  assert.public.equal((await f.request(assignment, { authKey: task.manageKey, replyId: "0".repeat(24) })).status, 404);
  const responses = await Promise.all(candidates.map(({ id }) =>
    f.request(assignment, { authKey: task.manageKey, replyId: id }),
  ));
  assert.public.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  const selected = await responses.find((r) => r.ok).json();
  assert.ok(candidates.some(({ id }) => id === selected.assignedReplyId));
  const detail = await (await f.request(`/api/tasks/${task.id}`)).json();
  const social = await (await f.request(`${path}/social`)).json();
  for (const view of [detail, social]) {
    assert.public.equal(view.taskAssigned, true);
    assert.equal(Object.hasOwn(view, "assignedReplyId"), false);
    assert.public.equal(view.taskState, "in_progress");
  }
  const third = await socialSession(f, task.id);
  assert.public.equal((await f.request(`${path}/replies`, await replyBody(task), third.cookie)).status, 409);
  assert.public.equal((await stateRequest(f, task.id, { authKey: task.manageKey, state: "open" })).status, 409);
  assert.equal((await (await manageRequest(f, task.id, { authKey: task.manageKey })).json()).assignedReplyId, selected.assignedReplyId);
  const reopen = await f.request(assignment, { authKey: task.manageKey, replyId: null });
  assert.public.equal(reopen.status, 200);
  assert.public.equal((await reopen.json()).taskState, "open");
  assert.public.equal((await f.request(`${path}/replies`, await replyBody(task), third.cookie)).status, 201);
});

test("tasks require title, description, reward and GPS; discover by type and share a canonical QR", async (t) => {
  const f = await fixture(t);
  for (const extra of [
    { title: "" },
    { description: "" },
    { reward: "" },
    { location: null },
    { retentionAccepted: false },
  ])
    assert.public.equal((await f.request("/api/tasks", taskBody(extra))).status, 400);
  const task = await createTask(f, {
    type: "poll",
    endsAt: 1,
    totalLikes: 900,
  });
  assert.public.equal(task.type, "task");
  assert.equal(task.signature, "Anonymous");
  assert.public.equal(task.totalLikes, 0);
  assert.equal(task.deleteAt - task.createdAt, 30 * DAY);
  assert.equal(task.endsAt, task.deleteAt);
  assert.equal(task.location, undefined);
  await f.create();
  const list = await (
    await f.request("/api/polls/search", { type: "task" })
  ).json();
  assert.deepEqual(
    list.polls.map((p) => p.id),
    [task.id],
  );
  assert.public.equal(
    (await (await f.request("/api/map/search", { type: "task" })).json())
      .polls[0].type,
    "task",
  );
  assert.public.equal(
    (await f.request("/api/map/search", { type: "bad" })).status,
    400,
  );
  assert.public.equal((await f.request(`/api/polls/${task.id}`)).status, 404);
  assert.public.equal((await f.request(`/vote/${task.id}`)).status, 404);
  assert.public.equal((await f.request(`/task/${task.id}`)).status, 200);
  assert.public.equal(
    (await f.request(`/api/tasks/${task.id}/qr.png?download=1`)).headers.get(
      "content-type",
    ),
    "image/png",
  );
  assert.public.equal((await f.request(`/api/polls/${task.id}/qr.png`)).status, 404);
});

test("anonymous likes are atomic and idempotent on polls and tasks, independent of votes", async (t) => {
  const f = await fixture(t);
  for (const p of [await f.create(), await createTask(f)]) {
    const session = await socialSession(f, p.id);
    assert.match(session.header, /HttpOnly/);
    assert.match(session.header, /Secure/);
    assert.match(session.header, /SameSite=Strict/);
    assert.match(session.header, new RegExp(`Path=/api/posts/${p.id}`));
    assert.match(session.header, /Max-Age=2592000/);
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        f.request(`/api/posts/${p.id}/likes`, {}, session.cookie),
      ),
    );
    assert.ok(responses.every((r) => r.status === 200));
    const state = await (
      await f.request(`/api/posts/${p.id}/social`, undefined, session.cookie)
    ).json();
    assert.public.equal(state.totalLikes, 1);
    assert.public.equal(state.hasLiked, true);
    assert.public.equal((await f.store.get(p.id)).totalVotes, 0);
    const disk = JSON.parse(
      await readFile(join(f.directory, `${p.id}.json`), "utf8"),
    );
    assert.equal(Object.keys(disk.likers).length, 1);
    assert.ok(!JSON.stringify(disk).includes(session.cookie.split("=")[1]));
    assert.public.equal((await f.request(`/api/posts/${p.id}/likes`, {})).status, 403);
    assert.public.equal(
      (
        await f.request(`/api/posts/${p.id}/likes`, {}, session.cookie, {
          origin: "https://other.test",
        })
      ).status,
      403,
    );
  }
  const reload = new PollStore(f.directory, { clock: f.now });
  await reload.init();
  assert.ok(reload.list().polls.every((p) => p.totalLikes === 1));
});

test("task replies require privacy consent; phone-only, email-only and both work; no public endpoint returns contacts", async (t) => {
  const f = await fixture(t),
    task = await createTask(f),
    session = await socialSession(f, task.id);
  assert.equal(session.data.acceptsPrivateContacts, true);
  for (const extra of [
    { email: "", phone: "" },
    { email: "bad" },
    { email: "", phone: "abc" },
    { privacyAccepted: false },
    // The former "contacts are public" acknowledgement is no longer accepted.
    { privacyAccepted: undefined, contactAccepted: true },
    { message: "" },
    { email: "bad\r\n@example.com" },
    // Contact details in public fields are rejected.
    { message: "Email me at helper@example.com" },
    { message: "Call +44 20 7946 0958 any time" },
    { message: "Text me: (416) 555-0123" },
    { name: "helper@example.com" },
  ]) {
    const r = await f.request(
      `/api/posts/${task.id}/replies`,
      await replyBody(task, extra),
      session.cookie,
    );
    assert.public.equal(r.status, 400, JSON.stringify(extra));
    assertNoContacts(await r.text(), "rejection");
  }
  for (const extra of [
    { email: "", phone: "+1 (416) 555-0123" },
    { email: "helper@example.com" },
    { email: "both@example.com", phone: "416-555-0124" },
  ]) {
    const r = await f.request(
      `/api/posts/${task.id}/replies`,
      await replyBody(task, extra),
      session.cookie,
    );
    assert.public.equal(r.status, 201);
    assert.public.equal(r.headers.get("cache-control"), "no-store, max-age=0");
    // The unauthenticated reply response is public social data.
    const body = await r.text();
    assertNoContacts(body, "POST replies");
    const result = JSON.parse(body);
    assert.equal(result.createdReplyId, result.replies.at(-1).id);
    f.advance(60000);
  }
  // Public text, counts and order are preserved.
  const state = await (await f.request(`/api/posts/${task.id}/social`)).json();
  assert.equal(state.createdReplyId, undefined);
  assert.equal(state.replies.length, 3);
  assert.deepEqual(Object.keys(state.replies[0]).sort(), [
    "createdAt",
    "id",
    "message",
    "name",
  ]);
  assert.equal(state.replies[0].message, "I can help on Saturday.");
  assert.equal(state.replies[0].name, "Neighbour");
  const like = await f.request(`/api/posts/${task.id}/likes`, {}, session.cookie);
  assert.public.equal(like.status, 200);
  for (const [label, response] of [
    ["GET social", await f.request(`/api/posts/${task.id}/social`)],
    ["GET social with cookie", await f.request(`/api/posts/${task.id}/social`, undefined, session.cookie)],
    ["POST likes", like],
    ["GET task", await f.request(`/api/tasks/${task.id}`)],
    ["GET posts", await f.request("/api/posts")],
    ["GET polls", await f.request("/api/polls")],
    ["POST search", await f.request("/api/posts/search", { type: "task" })],
    ["POST map", await f.request("/api/map/search", {})],
    ["POST state", await stateRequest(f, task.id, { key: task.manageKey, state: "in_progress" })],
  ]) {
    const text = await response.text();
    assertNoContacts(text, label);
    assert.ok(!text.includes("replyAuthors"), label);
    assert.ok(!text.includes("likers"), label);
  }
  const listed = (await (await f.request("/api/posts")).json()).polls[0];
  assert.equal(listed.replyCount, 3);
  assert.equal((await (await f.request(`/api/tasks/${task.id}`)).json()).replyCount, 3);
  // Only the authenticated management POST returns contacts.
  const managed = await (await manageRequest(f, task.id, { key: task.manageKey })).json();
  assert.deepEqual(
    (await decryptReplyContacts(task.password, managed, task.id)).map((r) => [r.message, r.phone, r.email]),
    [
      ["I can help on Saturday.", "+1 (416) 555-0123", undefined],
      ["I can help on Saturday.", undefined, "helper@example.com"],
      ["I can help on Saturday.", "416-555-0124", "both@example.com"],
    ],
  );
  // Contacts remain in the private store (and therefore in private backups).
  const disk = JSON.parse(await readFile(join(f.directory, `${task.id}.json`), "utf8"));
  assert.ok(!JSON.stringify(disk).includes("both@example.com"));
  const poll = await f.create(),
    pollSession = await socialSession(f, poll.id);
  assert.equal(pollSession.data.acceptsPrivateContacts, undefined);
  assert.public.equal(
    (
      await f.request(
        `/api/posts/${poll.id}/replies`,
        await replyBody(task),
        pollSession.cookie,
      )
    ).status,
    400,
  );
});

test("reply contacts are returned only after management-key verification, with private no-store caching", async (t) => {
  const f = await fixture(t),
    task = await createTask(f),
    other = await createTask(f),
    session = await socialSession(f, task.id);
  assert.public.equal(
    (await f.request(`/api/posts/${task.id}/replies`, await replyBody(task), session.cookie)).status,
    201,
  );
  for (const body of [
    {},
    { key: "0".repeat(64) },
    { key: other.manageKey },
    { key: task.manageKey.toUpperCase() },
  ]) {
    const r = await manageRequest(f, task.id, body);
    assert.public.equal(r.status, 403);
    assertNoContacts(await r.text(), "rejected manage");
  }
  // Keys in the URL are ignored, so contacts cannot be fetched via a link.
  const viaQuery = await f.request(`/api/tasks/${task.id}/manage?key=${task.manageKey}`, {});
  assert.public.equal(viaQuery.status, 403);
  assertNoContacts(await viaQuery.text(), "query-string manage");
  // GET is not a management route.
  assert.public.equal((await f.request(`/api/tasks/${task.id}/manage`)).status, 404);
  // Cross-origin requests are rejected even with the right key.
  const crossSite = await manageRequest(f, task.id, { key: task.manageKey }, { origin: "https://evil.example" });
  assert.public.equal(crossSite.status, 403);
  assertNoContacts(await crossSite.text(), "cross-site manage");
  // Another task's key never reveals this task's contacts.
  const otherManaged = await (await manageRequest(f, other.id, { key: other.manageKey })).json();
  assert.deepEqual(otherManaged.replies, []);
  const ok = await manageRequest(f, task.id, { key: task.manageKey });
  assert.public.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store, private, max-age=0");
  assert.public.equal(ok.headers.get("pragma"), "no-cache");
  const data = await ok.json();
  assert.equal((await decryptReplyContacts(task.password, data, task.id))[0].email, "helper@example.com");
  assert.equal(data.manageKey, undefined);
  assert.equal(data.manageKeyHash, undefined);
  assert.equal(data.replyAuthors, undefined);
  // Contacts share the task's 30-day lifecycle.
  f.advance(30 * DAY - 1);
  assert.public.equal((await manageRequest(f, task.id, { key: task.manageKey })).status, 200);
  f.advance(1);
  const expired = await manageRequest(f, task.id, { key: task.manageKey });
  assert.public.equal(expired.status, 404);
  assertNoContacts(await expired.text(), "expired manage");
});

test("replies stored before contacts became private are hidden publicly but shown to the management link", async (t) => {
  const f = await fixture(t),
    task = await createTask(f);
  const path = join(f.directory, `${task.id}.json`),
    disk = JSON.parse(await readFile(path, "utf8"));
  // Shape written by the previous version: contacts at top level, empty
  // strings for omitted fields.
  disk.replies = [
    { id: "a".repeat(24), name: "Old helper", message: "Still available.", phone: "+1 416 555 0199", email: "", createdAt: f.now() },
    { id: "b".repeat(24), name: "Anonymous", message: "Me too.", phone: "", email: "old@example.com", createdAt: f.now() },
  ];
  await writeFile(path, JSON.stringify(disk));
  const social = await f.request(`/api/posts/${task.id}/social`);
  const text = await social.text();
  assert.ok(!text.includes("+1 416 555 0199"));
  assert.ok(!text.includes("old@example.com"));
  const data = JSON.parse(text);
  assert.deepEqual(data.replies.map((r) => [r.name, r.message]), [
    ["Old helper", "Still available."],
    ["Anonymous", "Me too."],
  ]);
  const managed = await (await manageRequest(f, task.id, { key: task.manageKey })).json();
  assert.deepEqual(
    managed.replies.map((r) => [r.phone, r.email]),
    [["+1 416 555 0199", undefined], [undefined, "old@example.com"]],
  );
});

test("contact detection in public reply fields ignores dates, times and prices", async () => {
  const { looksLikeContact } = await import("../src/validation.js");
  for (const value of [
    "Reach me at someone@example.org",
    "+1 416 555 0123",
    "+442079460958",
    "(416) 555-0123",
    "416.555.0123",
    "4165550123",
  ])
    assert.equal(looksLikeContact(value), true, value);
  for (const value of [
    "I can help on Saturday.",
    "Available 2026-11-09 10:00 to 14:30",
    "CAD 30 or a coffee",
    "Around 1,000,000 leaves to rake",
    "Unit 12, 3 hours",
    "@neighbour sure",
  ])
    assert.equal(looksLikeContact(value), false, value);
});

test("reply bursts serialize and full post expiry removes likes, replies, contacts and all endpoints", async (t) => {
  const f = await fixture(t),
    task = await createTask(f),
    session = await socialSession(f, task.id);
  const burst = await Promise.all(
    Array.from({ length: 10 }, async () =>
      f.request(`/api/posts/${task.id}/replies`, await replyBody(task), session.cookie),
    ),
  );
  assert.public.equal(burst.filter((r) => r.status === 201).length, 1);
  assert.public.equal(burst.filter((r) => r.status === 429).length, 9);
  await f.request(`/api/posts/${task.id}/likes`, {}, session.cookie);
  f.advance(7 * DAY);
  assert.public.equal(
    (await f.request(`/api/posts/${task.id}/likes`, {}, session.cookie)).status,
    200,
  );
  assert.public.equal((await f.request(`/api/tasks/${task.id}`)).status, 200);
  f.advance(23 * DAY);
  for (const route of [
    `/task/${task.id}`,
    `/api/tasks/${task.id}`,
    `/api/tasks/${task.id}/qr.png`,
    `/api/posts/${task.id}/social`,
  ])
    assert.public.equal((await f.request(route)).status, 404);
  assert.public.equal(
    (
      await f.request(
        `/api/posts/${task.id}/replies`,
        await replyBody(task),
        session.cookie,
      )
    ).status,
    404,
  );
  assert.public.equal(
    (await f.request(`/api/posts/${task.id}/likes`, {}, session.cookie)).status,
    404,
  );
  assert.public.equal(
    (await readdir(f.directory)).filter((n) => n.endsWith(".json")).length,
    0,
  );
});

test("legacy polls initialize social fields without changing votes or exposing hashes", async (t) => {
  const f = await fixture(t),
    poll = await f.create();
  const path = join(f.directory, `${poll.id}.json`),
    disk = JSON.parse(await readFile(path, "utf8"));
  for (const key of ["type", "likers", "totalLikes", "replies", "replyAuthors"])
    delete disk[key];
  await writeFile(path, JSON.stringify(disk));
  const session = await socialSession(f, poll.id);
  assert.equal(session.data.totalLikes, 0);
  assert.public.equal(
    (await f.request(`/api/posts/${poll.id}/likes`, {}, session.cookie)).status,
    200,
  );
  const result = await (await f.request(`/api/polls/${poll.id}`)).json();
  assert.public.equal(result.totalLikes, 1);
  assert.public.equal(result.totalVotes, 0);
  assert.public.equal(result.type, "poll");
  assert.ok(!("likers" in result));
});

test("legacy listing links redirect to PostList and preserve query parameters", async (t) => {
  const f = await fixture(t);
  // fetch defaults to following redirects, so check the alias directly.
  const response = await fetch(
    (await f.request("/healthz")).url.replace(
      "/healthz",
      "/VoteList?type=task&status=open",
    ),
    { redirect: "manual" },
  );
  assert.public.equal(response.status, 308);
  assert.equal(
    response.headers.get("location"),
    "/PostList?type=task&status=open",
  );
  const canonical = await f.request("/PostList");
  assert.public.equal(canonical.status, 200);
  const html = await canonical.text();
  assert.ok(html.includes('href="/PostList"'));
  assert.ok(!html.includes("VoteList"));
  const manifest = await (await f.request("/manifest.webmanifest")).json();
  assert.ok(
    manifest.shortcuts.some(
      (s) => s.url === "/PostList" && s.name.includes("PostList"),
    ),
  );
});

// ---------------------------------------------------------------------------
// Task progress states and private management links
// ---------------------------------------------------------------------------
const manage = (f, id, body, headers) =>
  f.request(`/api/tasks/${id}/manage`, body, undefined, headers);
const setState = (f, id, body, headers) =>
  f.request(`/api/tasks/${id}/state`, body, undefined, headers);

test("task creation returns a private management key once; only its hash is stored and it never leaks", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f, {
    taskState: "completed",
    manageKeyHash: "0".repeat(64),
  });
  assert.match(task.manageKey, /^[a-f0-9]{64}$/);
  assert.notEqual(task.manageKey, "f".repeat(64));
  assert.public.equal(task.taskState, "open");
  assert.public.equal(task.status, "open");
  assert.equal(task.manageKeyHash, undefined);
  const disk = JSON.parse(
    await readFile(join(f.directory, `${task.id}.json`), "utf8"),
  );
  assert.match(disk.manageKeyHash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.public.equal(disk.taskState, "open");
  assert.ok(!JSON.stringify(disk).includes(task.manageKey));
  assert.ok(!("manageKey" in disk));
  const session = await socialSession(f, task.id);
  for (const response of [
    await f.request(`/api/tasks/${task.id}`),
    await f.request("/api/posts"),
    await f.request("/api/posts/search", { type: "task" }),
    await f.request("/api/map/search", {}),
    await f.request(`/api/posts/${task.id}/social`, undefined, session.cookie),
  ]) {
    const text = await response.text();
    assert.ok(!text.includes(task.manageKey), "management key leaked");
    assert.ok(!text.includes(disk.manageKeyHash), "management hash leaked");
    assert.ok(!text.includes("manageKey"), "management field leaked");
  }
  const reopened = new PollStore(f.directory, { clock: f.now });
  await reopened.init();
  assert.ok(!JSON.stringify(reopened.list()).includes(disk.manageKeyHash));
  // A poll's management credential is separate from task state.
  const poll = await f.create();
  assert.match(poll.manageKey, /^[a-f0-9]{64}$/);
  assert.public.equal(poll.taskState, undefined);
});

test("only the matching management key can read management state or change status", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f),
    other = await createTask(f);
  const poll = await f.create();
  for (const body of [
    {},
    { key: "" },
    { key: "nope" },
    { key: "A".repeat(64) },
    { key: "0".repeat(64) },
    { key: other.manageKey },
    { key: [task.manageKey] },
  ]) {
    assert.public.equal((await manage(f, task.id, body)).status, 403);
    assert.public.equal(
      (await setState(f, task.id, { ...body, state: "completed" })).status,
      403,
    );
  }
  // Cross-site requests are rejected even with the correct key.
  assert.public.equal(
    (
      await setState(
        f,
        task.id,
        { key: task.manageKey, state: "closed" },
        { origin: "https://evil.example" },
      )
    ).status,
    403,
  );
  // Keys are never accepted from the URL.
  assert.public.equal(
    (await f.request(`/api/tasks/${task.id}/state?key=${task.manageKey}`, { state: "closed" })).status,
    403,
  );
  assert.public.equal(
    (await setState(f, poll.id, { key: task.manageKey, state: "closed" })).status,
    404,
  );
  assert.public.equal(
    (await setState(f, task.id, { key: task.manageKey, state: "deleted" })).status,
    400,
  );
  assert.public.equal((await f.store.get(task.id)).taskState, "open");
  const ok = await manage(f, task.id, { key: task.manageKey });
  assert.public.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store, private, max-age=0");
  const data = await ok.json();
  assert.public.equal(data.taskState, "open");
  assert.deepEqual(data.replies, []);
  assert.equal(data.manageKey, undefined);
  assert.equal(data.manageKeyHash, undefined);
  assert.public.equal((await f.request(`/task/${task.id}/manage`)).status, 200);
  assert.public.equal((await f.request(`/task/${poll.id}/manage`)).status, 404);
});

test("progress states: in progress accepts replies; completed and closed are final and reject new replies", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f);
  const session = await socialSession(f, task.id);
  const reply = async () =>
    f.request(`/api/posts/${task.id}/replies`, await replyBody(task), session.cookie);
  let r = await setState(f, task.id, { key: task.manageKey, state: "in_progress" });
  assert.public.equal(r.status, 200);
  let data = await r.json();
  assert.public.equal(data.taskState, "in_progress");
  assert.public.equal(data.status, "open");
  assert.equal(data.endsAt, task.endsAt);
  assert.equal(data.deleteAt, task.deleteAt);
  assert.public.equal((await reply()).status, 201);
  f.advance(60000);
  r = await setState(f, task.id, { key: task.manageKey, state: "open" });
  assert.public.equal((await r.json()).taskState, "open");
  r = await setState(f, task.id, { key: task.manageKey, state: "completed" });
  data = await r.json();
  assert.public.equal(data.taskState, "completed");
  assert.public.equal(data.status, "closed");
  assert.equal(data.deleteAt, task.deleteAt, "retention must not change");
  const rejected = await reply();
  assert.public.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error, "This task is completed and no longer accepts replies.");
  for (const state of ["open", "in_progress", "closed"])
    assert.public.equal(
      (await setState(f, task.id, { key: task.manageKey, state })).status,
      409,
    );
  // Repeating the current final state is idempotent.
  assert.public.equal(
    (await setState(f, task.id, { key: task.manageKey, state: "completed" })).status,
    200,
  );
  const social = await (
    await f.request(`/api/posts/${task.id}/social`, undefined, session.cookie)
  ).json();
  assert.public.equal(social.taskState, "completed");
  assert.equal(social.replies.length, 1, "existing replies stay visible");
  // Likes remain available; they never reopen a task.
  assert.public.equal(
    (await f.request(`/api/posts/${task.id}/likes`, {}, session.cookie)).status,
    200,
  );
  // Closed tasks behave the same.
  const closed = await createTask(f);
  const closedSession = await socialSession(f, closed.id);
  await setState(f, closed.id, { key: closed.manageKey, state: "closed" });
  const closedReply = await f.request(
    `/api/posts/${closed.id}/replies`,
    await replyBody(task),
    closedSession.cookie,
  );
  assert.public.equal(closedReply.status, 409);
  assert.equal((await closedReply.json()).error, "This task is closed and no longer accepts replies.");
  // Status filters and map reflect final states.
  const open = await (
    await f.request("/api/posts/search", { type: "task", status: "open" })
  ).json();
  assert.public.deepEqual(open.polls.map((p) => p.id), []);
  const ended = await (
    await f.request("/api/posts/search", { type: "task", status: "closed" })
  ).json();
  assert.deepEqual(
    ended.polls.map((p) => [p.id, p.taskState]).sort(),
    [
      [task.id, "completed"],
      [closed.id, "closed"],
    ].sort(),
  );
  const pins = await (await f.request("/api/map/search", { type: "task" })).json();
  assert.ok(pins.polls.every((p) => p.status === "closed"));
  assert.public.deepEqual(
    pins.polls.map((p) => p.taskState).sort(),
    ["closed", "completed"],
  );
  // Persisted across restart.
  const reopened = new PollStore(f.directory, { clock: f.now });
  await reopened.init();
  assert.public.equal((await reopened.get(task.id)).taskState, "completed");
});

test("managed tasks still leave the website at exactly 30 days, including management endpoints", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f);
  await setState(f, task.id, { key: task.manageKey, state: "in_progress" });
  f.advance(30 * DAY - 1);
  assert.public.equal((await manage(f, task.id, { key: task.manageKey })).status, 200);
  f.advance(1);
  for (const response of [
    await manage(f, task.id, { key: task.manageKey }),
    await setState(f, task.id, { key: task.manageKey, state: "completed" }),
    await f.request(`/task/${task.id}/manage`),
    await f.request(`/api/tasks/${task.id}`),
  ])
    assert.public.equal(response.status, 404);
  await f.store.sweep();
  assert.public.equal(
    (await readdir(f.directory)).filter((n) => n.endsWith(".json")).length,
    0,
  );
});

test("legacy tasks without progress fields stay open, reject new replies and cannot be managed", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f);
  const path = join(f.directory, `${task.id}.json`),
    disk = JSON.parse(await readFile(path, "utf8"));
  delete disk.taskState;
  delete disk.manageKeyHash;
  // A reply stored by the previous version, when contacts were public.
  disk.replies = [
    { id: "c".repeat(24), name: "Earlier", message: "Earlier reply.", phone: "", email: "legacy@example.com", createdAt: f.now() },
  ];
  await writeFile(path, JSON.stringify(disk));
  const fresh = new PollStore(f.directory, { clock: f.now });
  await fresh.init();
  assert.public.equal((await fresh.get(task.id)).taskState, "open");
  const result = await (await f.request(`/api/tasks/${task.id}`)).json();
  assert.public.equal(result.taskState, "open");
  assert.public.equal(result.status, "open");
  const session = await socialSession(f, task.id);
  assert.equal(session.data.taskState, "open");
  // Nobody holds a key, so contacts cannot be retrieved and new replies are prevented.
  assert.equal(session.data.acceptsPrivateContacts, false);
  assert.ok(!JSON.stringify(session.data).includes("legacy@example.com"));
  assert.deepEqual(session.data.replies.map((r) => r.message), ["Earlier reply."]);
  for (const extra of [{}, { email: "", phone: "+1 416 555 0123" }, { email: "", phone: "" }]) {
    const rejected = await f.request(`/api/posts/${task.id}/replies`, await replyBody(task, extra), session.cookie);
    if (extra.email === "" && extra.phone === "") {
      assert.public.equal(rejected.status, 400);
    } else {
      assert.public.equal(rejected.status, 409);
      const { error } = await rejected.json();
      assert.match(error, /no private management link/);
      assert.match(error, /cannot retrieve contact details/);
    }
  }
  // Contact details smuggled into public fields are rejected by input validation first.
  assert.public.equal(
    (await f.request(`/api/posts/${task.id}/replies`, await replyBody(task, { email: "", message: "Mail me: x@example.com" }), session.cookie)).status,
    400,
  );
  // The originally issued key no longer matches anything stored, so the
  // management view (and its contacts) is unavailable.
  assert.public.equal(
    (await setState(f, task.id, { key: task.manageKey, state: "closed" })).status,
    403,
  );
  const managed = await manage(f, task.id, { key: task.manageKey });
  assert.public.equal(managed.status, 403);
  assert.ok(!(await managed.text()).includes("legacy@example.com"));
  const list = await (
    await f.request("/api/posts/search", { type: "task", status: "open" })
  ).json();
  assert.deepEqual(list.polls.map((p) => p.id), [task.id]);
});

test("six distinct browser cookies freeze polls, tasks and giveaways through every access path", async (t) => {
  const f = await fixture(t);
  const poll = await f.create({ mapVisible: true });
  const voteCookie = await f.session(poll.id);
  assert.public.equal((await f.request(`/api/polls/${poll.id}/votes`, { optionId: 1 }, voteCookie)).status, 200);
  const task = await createTask(f, { mapVisible: true });
  const giveaway = await f.store.create({
    type: "sale", giveawayVersion: 1, title: "Free chair", options: [],
    location: { latitude: 43, longitude: -79 }, mapVisible: true,
  });
  const unrelated = await f.create({ title: "Unrelated", mapVisible: true });
  const unrelatedSession = await socialSession(f, unrelated.id);
  for (const [post, apiType, page] of [
    [poll, "polls", "vote"], [task, "tasks", "task"], [giveaway, "sales", "sale"],
  ]) {
    const detail = `/api/${apiType}/${post.id}`;
    const social = `/api/posts/${post.id}`;
    const path = `${social}/reports`;
    const report = (cookie, headers) => f.request(path, {}, cookie, headers);
    assert.public.equal((await report()).status, 403, "report requires a browser cookie");
    assert.public.equal((await report(unrelatedSession.cookie)).status, 403, "cookie is scoped to one post");
    const sessions = await Promise.all(Array.from({ length: 6 }, () => socialSession(f, post.id)));
    const first = sessions[0];
    assert.public.equal(first.data.hasReported, false);
    assert.match(first.header, /; HttpOnly/);
    assert.match(first.header, /; Secure/);
    assert.match(first.header, /; SameSite=Strict/);
    assert.public.equal((await report(first.cookie, { origin: "https://other.example" })).status, 403);
    const duplicates = await Promise.all(Array.from({ length: 8 }, () => report(first.cookie)));
    for (const r of duplicates) {
      assert.public.equal(r.status, 200);
      assert.public.deepEqual(await r.json(), { hasReported: true, frozen: false });
    }
    const afterReport = await (await f.request(`${social}/social`, undefined, first.cookie)).json();
    assert.public.equal(afterReport.hasReported, true);
    assert.public.equal(afterReport.hasLiked, false);
    for (const session of sessions.slice(1, 5)) {
      const r = await report(session.cookie);
      assert.public.equal(r.status, 200);
      assert.public.deepEqual(await r.json(), { hasReported: true, frozen: false });
    }
    assert.public.equal((await f.request(detail)).status, 200, "five reports leave the post accessible");
    assert.public.equal((await f.request(`/${page}/${post.id}`)).status, 200);
    for (const [listing, body] of [["/api/posts", undefined], ["/api/map/search", {}]]) {
      const { polls } = await (await f.request(listing, body)).json();
      assert.ok(polls.some(({ id }) => id === post.id), listing);
    }
    const before = await (await f.request(detail)).text();
    assert.doesNotMatch(before, /reportHashes|frozenAt/);
    const sixth = await report(sessions[5].cookie);
    assert.public.equal(sixth.status, 200);
    assert.public.deepEqual(await sixth.json(), { hasReported: true, frozen: true });
    const blocked = [
      [detail], [`${detail}/qr.png`], [`/${page}/${post.id}`], [`${social}/social`],
      [`${social}/likes`, {}, first.cookie], [path, {}, first.cookie],
    ];
    if (page === "vote") {
      blocked.push([`${detail}/votes`, { optionId: 1 }, voteCookie]);
    } else {
      blocked.push(
        [`/${page}/${post.id}/manage`], [`${detail}/manage`, { key: post.manageKey }],
        [`${detail}/state`, { key: post.manageKey, state: "closed" }],
      );
    }
    if (page === "task") blocked.push([`${social}/replies`, await replyBody(task), first.cookie]);
    for (const [endpoint, body, cookie] of blocked) {
      const response = await f.request(endpoint, body, cookie);
      assert.public.equal(response.status, 404, endpoint);
      assert.equal(response.headers.get("set-cookie"), null, endpoint);
    }
  }
  for (const [path, body] of [["/api/posts", undefined], ["/api/polls", undefined], ["/api/posts/search", {}], ["/api/polls/search", {}], ["/api/map/search", {}]]) {
    const { polls } = await (await f.request(path, body)).json();
    assert.deepEqual(polls.map(({ id }) => id), [unrelated.id], path);
  }
  assert.public.equal(f.store.count(), 1);
  assert.public.equal(f.store.storedCount(), 4);
  const reopened = new PollStore(f.directory, { clock: f.now });
  await reopened.init();
  assert.deepEqual(reopened.list().polls.map(({ id }) => id), [unrelated.id]);
  await assert.rejects(reopened.get(task.id), { status: 404 });
  f.advance(7 * DAY);
  await reopened.sweep();
  assert.deepEqual((await reopened.read(poll.id)).data.voters, {});
  await assert.rejects(reopened.get(poll.id), { status: 404 });
  f.advance(23 * DAY);
  await reopened.sweep();
  assert.public.equal(reopened.storedCount(), 0);
});

test("publishers can take down local tasks, wanted, lost and found posts from any state", async (t) => {
  const f = await fixture(t);
  const openTask = await createTask(f, { title: "Open task", mapVisible: true });
  const assignedTask = await createTask(f, { title: "Assigned task", mapVisible: true });
  const dueTask = await createTask(f, { title: "Due task", taskDueAt: f.now() + 60000, mapVisible: true });
  const completedWanted = await createTask(f, {
    title: "Wanted chair", taskKind: "wanted", reward: undefined, mapVisible: true,
  });
  const closedLost = await createTask(f, {
    title: "Lost keys", taskKind: "lost", reward: undefined, images: [], mapVisible: true,
  });
  const openFound = await createTask(f, {
    title: "Found wallet", taskKind: "found", reward: undefined, images: [], mapVisible: true,
  });

  // Put posts into assigned/in_progress, past-deadline, completed, and closed states before takedown.
  const assignedSession = await socialSession(f, assignedTask.id);
  const assignedReply = await (
    await f.request(`/api/posts/${assignedTask.id}/replies`, await replyBody(assignedTask), assignedSession.cookie)
  ).json();
  assert.public.equal(
    (await f.request(`/api/tasks/${assignedTask.id}/assignment`, {
      authKey: assignedTask.manageKey, replyId: assignedReply.createdReplyId,
    })).status,
    200,
  );
  f.advance(120000); // dueTask is now past its taskDueAt deadline
  assert.public.equal(
    (await setState(f, completedWanted.id, { authKey: completedWanted.manageKey, state: "completed" })).status,
    200,
  );
  assert.public.equal(
    (await setState(f, closedLost.id, { authKey: closedLost.manageKey, state: "closed" })).status,
    200,
  );

  // Legacy SHA-256 hash-link task compatibility
  const legacyKey = "ab".repeat(32);
  const legacyTask = await createTask(f, { title: "Legacy SHA-256 task", mapVisible: true });
  const legacyDb = await f.store.read(legacyTask.id);
  legacyDb.data.manageKeyHash = voterHash(legacyKey);
  await f.store.write(legacyDb);
  legacyTask.manageKey = legacyKey;

  const posts = [openTask, assignedTask, dueTask, completedWanted, closedLost, openFound, legacyTask];
  assert.equal(f.store.count(), posts.length);

  for (const post of posts) {
    const taskPath = `/api/tasks/${post.id}`;
    const socialPath = `/api/posts/${post.id}`;
    const session = await socialSession(f, post.id);

    // Invalid/missing authKey or wrong origin returns 403 before withdrawal
    assert.public.equal((await setState(f, post.id, { state: "withdrawn" })).status, 403);
    assert.public.equal((await setState(f, post.id, { authKey: "not-hex", state: "withdrawn" })).status, 403);
    assert.public.equal((await setState(f, post.id, { authKey: "0".repeat(64), state: "withdrawn" })).status, 403);
    assert.public.equal(
      (await f.request(`${taskPath}/state`, { authKey: post.manageKey, state: "withdrawn" }, undefined, {
        origin: "https://other.example",
      })).status,
      403,
    );

    // Takedown succeeds from any state and is idempotent on retry
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await setState(f, post.id, { authKey: post.manageKey, state: "withdrawn" });
      assert.public.equal(res.status, 200);
      assert.match(res.headers.get("cache-control"), /no-store.*private/);
      assert.public.deepEqual(await res.json(), { withdrawn: true });
    }

    // Invalid/missing authKey STILL returns 403 after withdrawal (no withdrawal oracle)
    assert.public.equal((await setState(f, post.id, { state: "withdrawn" })).status, 403);
    assert.public.equal((await setState(f, post.id, { authKey: "bad", state: "withdrawn" })).status, 403);
    assert.public.equal((await setState(f, post.id, { authKey: "0".repeat(64), state: "withdrawn" })).status, 403);

    // Any non-withdrawn state transition after withdrawal returns 404
    for (const nextState of ["open", "in_progress", "completed", "closed"]) {
      const res = await setState(f, post.id, { authKey: post.manageKey, state: nextState });
      assert.public.equal(res.status, 404);
      assert.public.equal((await res.json()).error, "This post has been taken down.");
    }

    // Every live/manage/social/qr/reply/edit/assignment/HTML route returns 404
    const replyPayload = ["lost", "found"].includes(post.taskKind)
      ? {
          privateClaim: true,
          encryptedContact: await encryptReplyContact(post.contactPublicKey, {
            proof: "Private details", phone: "+1 416 555 0199",
          }, post.id),
          privacyAccepted: true,
        }
      : await replyBody(post);
    const jsonEndpoints = [
      [taskPath],
      [`${socialPath}/social`, undefined, session.cookie],
      [`${socialPath}/likes`, {}, session.cookie],
      [`${socialPath}/replies`, replyPayload, session.cookie],
      [`${socialPath}/reports`, {}, session.cookie],
      [`${taskPath}/manage`, { authKey: post.manageKey }],
      [`${taskPath}/edit`, { key: post.manageKey, description: "Should fail after takedown." }],
      [`${taskPath}/assignment`, { authKey: post.manageKey, replyId: null }],
    ];
    for (const [endpoint, body, cookie] of jsonEndpoints) {
      const res = await f.request(endpoint, body, cookie);
      assert.public.equal(res.status, 404, `${post.title}: ${endpoint}`);
      assert.public.equal((await res.json()).error, "This post has been taken down.", `${post.title}: ${endpoint}`);
    }
    for (const endpoint of [`/task/${post.id}`, `/task/${post.id}/manage`, `${taskPath}/qr.png`]) {
      const res = await f.request(endpoint);
      assert.public.equal(res.status, 404, `${post.title}: ${endpoint}`);
    }
  }

  // Discovery, map, count, and saved statuses immediately reflect withdrawal
  assert.public.equal(f.store.count(), 0);
  for (const type of ["all", "task", "wanted", "lost", "found"]) {
    assert.public.deepEqual((await (await f.request("/api/posts/search", { type, status: "all" })).json()).polls, []);
    assert.public.deepEqual((await (await f.request("/api/map/search", { type, status: "all" })).json()).polls, []);
  }
  const statuses = await (
    await f.request("/api/posts/statuses", {
      posts: posts.map(({ id }) => ({ type: "task", id })),
    })
  ).json();
  assert.deepEqual(statuses, {
    statuses: Array(posts.length).fill("unavailable"),
    refreshAfterMs: null,
  });
});

async function createV1TaskCredentialsForApi() {
  const subtle = webcrypto.subtle;
  const encoder = new TextEncoder();
  const password = randomBytes(32).toString("hex");
  const authKey = await deriveTaskAuthKey(password);
  const keyPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const spki = Buffer.from(await subtle.exportKey("spki", keyPair.publicKey));
  const pkcs8 = Buffer.from(await subtle.exportKey("pkcs8", keyPair.privateKey));
  const contactPublicKey = spki.toString("base64");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const baseKey = await subtle.importKey("raw", Buffer.from(password, "hex"), "HKDF", false, ["deriveKey"]);
  const wrappingKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("scaletag:task:private-key-wrap:v1") },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ciphertext = Buffer.from(
    await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(`scaletag:task:private-key-aad:v1:${contactPublicKey}`) },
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
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    },
  };
}

function makeV2ContactPublicKey(spkiLen, totalLen = 1 + 2 + spkiLen + 1568, versionByte = 0x02) {
  const buf = Buffer.alloc(totalLen);
  buf[0] = versionByte;
  buf.writeUInt16BE(spkiLen, 1);
  if (totalLen > 3) buf[3] = 0x30;
  return buf.toString("base64");
}

test("task and reply API validation accepts v1 and v2 payloads and rejects malformed keys, versions, extra keys, and kemCiphertext lengths", async (t) => {
  const f = await fixture(t);

  // 1. Accept and decrypt v1 task + v1 reply for HA/rolling backward compatibility
  const v1Creds = await createV1TaskCredentialsForApi();
  const v1Create = await f.request("/api/tasks", taskBody({
    title: "Legacy v1 task",
    authKey: v1Creds.authKey,
    contactPublicKey: v1Creds.contactPublicKey,
    encryptedPrivateKey: v1Creds.encryptedPrivateKey,
  }));
  assert.public.equal(v1Create.status, 201);
  const v1Task = await v1Create.json();
  const v1Session = await socialSession(f, v1Task.id);
  const v1EncryptedContact = await encryptReplyContact(
    v1Creds.contactPublicKey,
    { email: "v1-api@example.com", phone: "+1 416 555 0105" },
    v1Task.id,
  );
  assert.equal(v1EncryptedContact.version, 1);
  assert.public.equal((await f.request(`/api/posts/${v1Task.id}/replies`, {
    name: "Legacy Helper",
    message: "Can help with v1.",
    encryptedContact: v1EncryptedContact,
    privacyAccepted: true,
  }, v1Session.cookie)).status, 201);
  const v1Managed = await (await manageRequest(f, v1Task.id, { authKey: v1Creds.authKey })).json();
  const [v1Decoded] = await decryptReplyContacts(v1Creds.password, v1Managed, v1Task.id);
  assert.equal(v1Decoded.email, "v1-api@example.com");
  assert.equal(v1Decoded.phone, "+1 416 555 0105");

  // 2. Accept and decrypt v2 task + v2 reply
  const v2Creds = await createTaskCredentials();
  assert.equal(v2Creds.encryptedPrivateKey.version, 2);
  const v2Task = await createTask(f, { title: "Hybrid v2 task" });
  const v2Session = await socialSession(f, v2Task.id);
  const v2EncryptedContact = await encryptReplyContact(
    v2Task.contactPublicKey,
    { email: "v2-api@example.com", phone: "+1 416 555 0190" },
    v2Task.id,
  );
  assert.equal(v2EncryptedContact.version, 2);
  assert.public.equal((await f.request(`/api/posts/${v2Task.id}/replies`, {
    name: "Hybrid Helper",
    message: "Can help with v2.",
    encryptedContact: v2EncryptedContact,
    privacyAccepted: true,
  }, v2Session.cookie)).status, 201);
  const v2Managed = await (await manageRequest(f, v2Task.id, { authKey: v2Task.manageKey })).json();
  const [v2Decoded] = await decryptReplyContacts(v2Task.password, v2Managed, v2Task.id);
  assert.equal(v2Decoded.email, "v2-api@example.com");
  assert.equal(v2Decoded.phone, "+1 416 555 0190");

  // 3. Reject malformed contactPublicKey, mismatched versions, and bad encryptedPrivateKey on POST /api/tasks
  const badV1Key = Buffer.from(v1Creds.contactPublicKey, "base64");
  badV1Key[0] = 0x31;
  const invalidTaskPayloads = [
    ["v2 key with wrong version byte", { contactPublicKey: makeV2ContactPublicKey(91, 1662, 0x03), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key too short by 1 byte", { contactPublicKey: makeV2ContactPublicKey(91, 1661, 0x02), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key too long by 1 byte", { contactPublicKey: makeV2ContactPublicKey(91, 1663, 0x02), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key with spkiLen < 65", { contactPublicKey: makeV2ContactPublicKey(64, 1 + 2 + 64 + 1568, 0x02), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key with spkiLen > 128", { contactPublicKey: makeV2ContactPublicKey(129, 1 + 2 + 129 + 1568, 0x02), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key non-canonical base64 (missing padding)", { contactPublicKey: makeV2ContactPublicKey(90).slice(0, -1), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v2 key non-canonical base64 (url-safe)", { contactPublicKey: v2Creds.contactPublicKey.replace(/\+/g, "-").replace(/\//g, "_"), encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["v1 key not starting with 0x30", { contactPublicKey: badV1Key.toString("base64"), encryptedPrivateKey: v1Creds.encryptedPrivateKey }],
    ["mismatched v2 public key + v1 private key", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: v1Creds.encryptedPrivateKey }],
    ["mismatched v1 public key + v2 private key", { contactPublicKey: v1Creds.contactPublicKey, encryptedPrivateKey: v2Creds.encryptedPrivateKey }],
    ["encryptedPrivateKey version 3", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, version: 3 } }],
    ["encryptedPrivateKey string version", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, version: "2" } }],
    ["encryptedPrivateKey extra key", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, extra: "bad" } }],
    ["encryptedPrivateKey v1 extra key", { contactPublicKey: v1Creds.contactPublicKey, encryptedPrivateKey: { ...v1Creds.encryptedPrivateKey, extra: "bad" } }],
    ["encryptedPrivateKey bad salt length", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, salt: randomBytes(15).toString("base64") } }],
    ["encryptedPrivateKey bad iv length", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, iv: randomBytes(11).toString("base64") } }],
    ["encryptedPrivateKey short ciphertext", { contactPublicKey: v2Creds.contactPublicKey, encryptedPrivateKey: { ...v2Creds.encryptedPrivateKey, ciphertext: randomBytes(16).toString("base64") } }],
  ];
  for (const [label, override] of invalidTaskPayloads) {
    const res = await f.request("/api/tasks", taskBody({ authKey: v2Creds.authKey, ...override }));
    assert.public.equal(res.status, 400, `Expected 400 for ${label}`);
  }

  // 4. Reject bad kemCiphertext length, extra keys, mismatched versions, and bad fields on POST /api/posts/:id/replies
  const replySession = await socialSession(f, v2Task.id);
  const { kemCiphertext: _omitKem, ...v2MissingKem } = v2EncryptedContact;
  const invalidReplyEnvelopes = [
    ["v2 kemCiphertext 1567B", { ...v2EncryptedContact, kemCiphertext: randomBytes(1567).toString("base64") }],
    ["v2 kemCiphertext 1569B", { ...v2EncryptedContact, kemCiphertext: randomBytes(1569).toString("base64") }],
    ["v2 missing kemCiphertext", v2MissingKem],
    ["v2 extra key", { ...v2EncryptedContact, extra: "unexpected" }],
    ["v1 extra kemCiphertext key", { ...v1EncryptedContact, kemCiphertext: v2EncryptedContact.kemCiphertext }],
    ["v1 extra key", { ...v1EncryptedContact, extra: "unexpected" }],
    ["version 0", { ...v2EncryptedContact, version: 0 }],
    ["version 3", { ...v2EncryptedContact, version: 3 }],
    ["version string '2'", { ...v2EncryptedContact, version: "2" }],
    ["ephemeralPublicKey too short (64B)", { ...v2EncryptedContact, ephemeralPublicKey: randomBytes(64).toString("base64") }],
    ["ephemeralPublicKey too long (129B)", { ...v2EncryptedContact, ephemeralPublicKey: randomBytes(129).toString("base64") }],
    ["iv wrong length (11B)", { ...v2EncryptedContact, iv: randomBytes(11).toString("base64") }],
    ["ciphertext too short (16B)", { ...v2EncryptedContact, ciphertext: randomBytes(16).toString("base64") }],
  ];
  for (const [label, badEnvelope] of invalidReplyEnvelopes) {
    const res = await f.request(`/api/posts/${v2Task.id}/replies`, {
      name: "Validator",
      message: "Checking validation.",
      encryptedContact: badEnvelope,
      privacyAccepted: true,
    }, replySession.cookie);
    assert.public.equal(res.status, 400, `Expected 400 for reply ${label}`);
  }

  // Also ensure privateClaim (lost/found) enforces the same strict v2 encryptedContact validation.
  const lostTask = await createTask(f, { taskKind: "lost", title: "Lost keys", reward: undefined });
  const lostSession = await socialSession(f, lostTask.id);
  for (const [label, badEnvelope] of [
    ["privateClaim bad kemCiphertext length", { ...v2EncryptedContact, kemCiphertext: randomBytes(1567).toString("base64") }],
    ["privateClaim extra key", { ...v2EncryptedContact, extra: 1 }],
  ]) {
    const res = await f.request(`/api/posts/${lostTask.id}/replies`, {
      privateClaim: true,
      privacyAccepted: true,
      encryptedContact: badEnvelope,
    }, lostSession.cookie);
    assert.public.equal(res.status, 400, `Expected 400 for ${label}`);
  }
});
