import assert from "./evidence.mjs";
import sharp from "sharp";
import fixtures from "./fixtures/standard-cases.json" with { type: "json" };

function countPosts(page, endpoint) {
  let count = 0;
  page.on("request", r => {
    if (r.method() === "POST" && new URL(r.url()).pathname === endpoint) count++;
  });
  return () => count;
}

async function postResponse(page, endpoint, button) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === "POST"),
    button.click(),
  ]);
  return response;
}

async function fillSale(page, title) {
  await page.goto("/create/sale?lang=en");
  await page.locator("#sale-title").fill(title);
  await page.locator("#sale-description").fill("Clean and usable");
  await page.locator("#pickup-location").fill("Library entrance");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#sale-retention").check();
}

async function fillTask(page, title) {
  await page.goto("/create/task?lang=en");
  await page.locator("#task-title").fill(title);
  await page.locator("#task-description").fill("Help in the garden");
  await page.locator("#task-reward").fill("Tea");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#task-retention").check();
}

async function localTime(page, ms) {
  return page.evaluate(value => {
    const d = new Date(value);
    const n = value => String(value).padStart(2, "0");
    return `${d.getFullYear()}-${n(d.getMonth() + 1)}-${n(d.getDate())}T${n(d.getHours())}:${n(d.getMinutes())}`;
  }, ms);
}

async function pollAvailability({ page, newPage, mark }) {
  const { input, expected } = fixtures.polls[0];
  await page.goto("/create?lang=en");
  await page.locator("#title").fill(input.title);
  await page.locator("#signature").fill(input.signature);
  await page.locator("#selection-mode").selectOption(input.selectionMode);
  await page.locator("#results-visibility").selectOption(input.resultsVisibility);
  await page.locator("#post-visibility").selectOption(input.visibility);
  for (const [i, choice] of input.options.entries()) {
    if (i >= 2) await page.locator("#add-option").click();
    await page.getByLabel(`Option ${i + 1}`, { exact: true }).fill(choice);
  }
  assert.equal(await page.locator("#add-option").isDisabled(), expected.addOptionDisabled);
  await page.locator("#retention").check();
  mark("publication");
  const response = await postResponse(page, "/api/polls", page.locator("#publish"));
  if (!response.ok()) throw new Error("Poll fixture publication failed");
  const poll = await response.json();
  const visitor = await newPage();
  await visitor.goto(`/vote/${poll.id}?lang=en`);
  mark("visitor");
  await visitor.getByLabel(expected.visitorChoice, { exact: true }).waitFor();
}

async function taskLinkOnly({ page, newPage, mark }) {
  const { input, expected } = fixtures.tasks[0];
  await page.goto("/create/task?lang=en");
  for (const field of ["title", "description", "reward"]) await page.locator(`#task-${field}`).fill(input[field]);
  const visibility = page.locator("#post-visibility");
  const consent = page.locator("#task-map-consent");
  const disabled = [];
  for (const mode of [input.visibility, "public", input.visibility]) {
    await visibility.selectOption(mode);
    disabled.push(await consent.isDisabled());
  }
  assert.deepEqual(disabled, expected.consentDisabled);
  await page.locator("#task-retention").check();
  mark("publication");
  const response = await postResponse(page, "/api/tasks", page.locator("#publish-task"));
  if (!response.ok()) throw new Error("Task fixture publication failed");
  assert.equal(response.request().postDataJSON().visibility, expected.submittedVisibility);
  mark("visitor");
  const task = await response.json();
  const visitor = await newPage();
  await visitor.goto(`/task/${task.id}?lang=en`);
  await visitor.getByRole("heading", { name: input.title, exact: true, level: 1 }).waitFor();
  await visitor.getByText(input.description, { exact: true }).waitFor();
  await visitor.getByRole("heading", { name: input.reward, exact: true, level: 2 }).waitFor();
}

async function pollSchedule({ page, clock, mark }) {
  await page.goto("/create?lang=en");
  await page.locator("#title").fill("Choose a garden shift");
  await page.locator("#signature").fill("Neighbour");
  await page.getByLabel("Option 1", { exact: true }).fill("Morning");
  await page.getByLabel("Option 2", { exact: true }).fill("Evening");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#retention").check();
  const row = page.locator("#option-inputs .option-input").first();
  await row.locator("summary").click();
  const start = await localTime(page, clock() + 3600000);
  await row.getByLabel("Start time").fill(start);
  await row.getByLabel("End time").fill(start);
  const posts = countPosts(page, "/api/polls");
  mark("refusal");
  await page.locator("#publish").click();
  await page.locator("#form-error").filter({ hasText: "Choose a valid start and end time for this option." }).waitFor();
  assert.public.equal(posts(), 0);
  await row.getByLabel("End time").fill(await localTime(page, clock() + 7200000));
  mark("publication");
  const response = await postResponse(page, "/api/polls", page.locator("#publish"));
  assert.public.equal(posts(), 1);
  assert.public.equal(response.status(), 201);
  const poll = await response.json();
  assert.public.equal(poll.options[0].endsAt - poll.options[0].startsAt, 3600000);
}

async function saleQuantity({ page, mark }) {
  await fillSale(page, "Stack of boxes");
  const quantity = page.locator("#sale-quantity");
  const posts = countPosts(page, "/api/sales");
  await quantity.fill("100");
  mark("refusal");
  assert.public.equal(await quantity.evaluate(input => input.validity.rangeOverflow), true);
  await page.locator("#publish-sale").click();
  assert.equal(new URL(page.url()).pathname, "/create/sale");
  assert.public.equal(posts(), 0);
  await quantity.fill("99");
  mark("publication");
  const response = await postResponse(page, "/api/sales", page.locator("#publish-sale"));
  assert.public.equal(posts(), 1);
  assert.public.equal(response.status(), 201);
  assert.public.equal((await response.json()).remainingQuantity, 99);
}

async function saleInvalidImage({ page, mark }) {
  await fillSale(page, "Garden shelf");
  const images = page.locator("#sale-images");
  const posts = countPosts(page, "/api/sales");
  await images.setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("not an image") });
  mark("refusal");
  await page.locator("#publish-sale").click();
  await page.locator("#sale-error").filter({ hasText: "Choose at most 2 JPEG, PNG or WebP photos, each at most 1 MiB." }).waitFor();
  assert.public.equal(posts(), 0);
  await images.setInputFiles([]);
  mark("publication");
  const response = await postResponse(page, "/api/sales", page.locator("#publish-sale"));
  assert.public.equal(posts(), 1);
  assert.public.equal(response.status(), 201);
  assert.public.deepEqual((await response.json()).images, []);
}

async function draftKinds({ page, mark }) {
  await fillTask(page, "Garden task");
  await page.waitForFunction(() => localStorage.getItem("scaletag-text-draft-task")?.includes('"unlisted"'));
  await page.goto("/create/wanted?lang=en");
  await page.locator("#task-title").fill("Wanted garden tools");
  await page.locator("#task-description").fill("A small hand tool");
  await page.waitForFunction(() => localStorage.getItem("scaletag-text-draft-wanted")?.includes("A small hand tool"));
  await page.goto("/create/task?lang=en");
  assert.public.equal(await page.locator("#task-title").inputValue(), "Garden task");
  await page.locator("#task-retention").check();
  mark("publication");
  const response = await postResponse(page, "/api/tasks", page.locator("#publish-task"));
  assert.public.equal(response.status(), 201);
  await page.getByRole("heading", { name: "Manage this task" }).waitFor();
  await page.goto("/create/wanted?lang=en");
  mark("persistence");
  assert.public.equal(await page.locator("#task-title").inputValue(), "Wanted garden tools");
  assert.public.equal(await page.locator("#task-description").inputValue(), "A small hand tool");
}

async function pickupDraft({ page, mark }) {
  await fillSale(page, "Spare planter");
  await page.locator("#sale-quantity").fill("4");
  await page.locator("#pickup-method").selectOption("request");
  await page.waitForFunction(() => localStorage.getItem("scaletag-text-draft-sale")?.includes('"request"'));
  await page.reload();
  assert.public.equal(await page.locator("#pickup-method").inputValue(), "request");
  assert.public.equal(await page.locator("#sale-quantity").isDisabled(), true);
  assert.equal(await page.locator("#pickup-location-label").textContent(), "Pickup location (private)");
  await page.locator("#pickup-method").selectOption("direct");
  assert.public.equal(await page.locator("#sale-quantity").inputValue(), "4");
  await page.locator("#sale-retention").check();
  mark("publication");
  const response = await postResponse(page, "/api/sales", page.locator("#publish-sale"));
  assert.public.equal(response.status(), 201);
  assert.public.equal((await response.json()).remainingQuantity, 4);
}

async function cancelUnavailable({ page, request, mark }) {
  const poll = await request("/api/polls", {
    title: "Garden meeting", signature: "Neighbour", options: ["Morning", "Evening"],
    visibility: "unlisted", selectionMode: "multiple", allowIfNeeded: true, retentionAccepted: true,
  }, 201);
  await page.goto(`/vote/${poll.id}?lang=en`);
  const votes = countPosts(page, `/api/polls/${poll.id}/votes`);
  let cancelled = false;
  page.once("dialog", dialog => {
    cancelled = dialog.type() === "confirm";
    return dialog.dismiss();
  });
  mark("refusal");
  await page.locator("#cast-vote").click();
  assert.public.equal(cancelled, true);
  assert.public.equal(votes(), 0);
  await page.getByLabel("Morning", { exact: true }).selectOption("if-needed");
  mark("confirmation");
  await page.locator("#cast-vote").click();
  await page.getByText("Your vote is counted ✓", { exact: true }).waitFor();
  assert.public.equal(votes(), 1);
}

async function taskDeadline({ page, clock, mark }) {
  await fillTask(page, "Garden cleanup");
  await page.locator("#task-due-at").fill(await localTime(page, clock() - 3600000));
  mark("refusal");
  const rejected = await postResponse(page, "/api/tasks", page.locator("#publish-task"));
  assert.public.equal(rejected.status(), 400);
  await page.locator("#task-error").filter({ hasText: "Choose a future deadline within the task’s 30-day lifetime." }).waitFor();
  await page.locator("#task-due-at").fill(await localTime(page, clock() + 7200000));
  mark("publication");
  const created = await postResponse(page, "/api/tasks", page.locator("#publish-task"));
  assert.public.equal(created.status(), 201);
  assert.equal((await created.json()).taskDueAt, clock() + 7200000);
}

async function removeSalePhoto({ page, newPage, request, mark }) {
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#234567" } }).png().toBuffer();
  const sale = await request("/api/sales", {
    title: "Garden pot", description: "A small pot", pickupLocation: "Library entrance",
    visibility: "unlisted", retentionAccepted: true, images: [`data:image/png;base64,${png.toString("base64")}`],
  }, 201);
  const visitor = await newPage();
  await visitor.goto(`/sale/${sale.id}?lang=en`);
  await visitor.locator(".sale-photos img").waitFor();
  await page.goto(`/sale/${sale.id}/manage#key=${sale.manageKey}`);
  await page.getByRole("heading", { name: "Manage giveaway" }).waitFor();
  await page.getByText("Edit public details", { exact: true }).click();
  await page.locator("#owner-remove-photos").check();
  mark("management");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("Changes saved.", { exact: true }).waitFor();
  await visitor.reload();
  mark("visitor");
  await visitor.getByRole("heading", { name: sale.title, exact: true }).waitFor();
  assert.public.equal(await visitor.locator(".sale-photos img").count(), 0);
}

export const actions = {
  "poll-availability": pollAvailability,
  "task-link-only": taskLinkOnly,
  "poll-schedule-validation": pollSchedule,
  "sale-quantity-boundary": saleQuantity,
  "sale-invalid-photo": saleInvalidImage,
  "task-wanted-drafts": draftKinds,
  "sale-pickup-draft": pickupDraft,
  "poll-cancel-unavailable": cancelUnavailable,
  "task-deadline-rejection": taskDeadline,
  "sale-photo-removal": removeSalePhoto,
};
