// Tests for the Worker API with fake AI backends and an in-memory Durable
// Object. No Cloudflare account needed. Run: npm test
import assert from "node:assert/strict";
import http from "node:http";
import { onRequestPost as pagesApi } from "../src/pages.js";
import { onRequestPost as unlock } from "../src/unlock.js";
import { Guard } from "../src/guard.js";

// ---------- helpers ----------
// In-memory stand-in for the GUARD Durable Object binding.
function fakeGuard(env) {
  const data = new Map();
  let alarmAt = null;
  const clone = (v) => (v === undefined ? v : structuredClone(v));
  const storage = {
    async get(k) { return clone(data.get(k)); },
    async put(k, v) {
      if (typeof k === "object") for (const [a, b] of Object.entries(k)) data.set(a, clone(b));
      else data.set(k, clone(v));
    },
    async delete(k) { for (const key of [].concat(k)) data.delete(key); },
    async list({ prefix }) { return new Map([...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, clone(v)])); },
    async getAlarm() { return alarmAt; },
    async setAlarm(t) { alarmAt = t; },
  };
  const obj = new Guard({ storage }, env);
  return {
    data,
    obj,
    async runAlarm() { alarmAt = null; await obj.alarm(); }, // simulate Cloudflare firing the alarm
    alarmSet: () => alarmAt != null,
    binding: { idFromName: () => "id", get: () => ({ fetch: (url, init) => obj.fetch(new Request("https://guard/", init)) }) },
  };
}
function makeEnv(extra = {}) {
  const env = { APP_PASSWORD: "test-pass", KILL_PASSWORD: "test-kill", ...extra };
  const g = fakeGuard(env);
  env.GUARD = g.binding;
  return { env, g };
}
const H = { "x-app-password": "test-pass" };
const req = (body, headers = H) =>
  new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const call = async (fn, env, body, headers) => {
  const res = await fn({ request: req(body, headers), env });
  return { status: res.status, data: await res.json() };
};
const api = (env, body, headers) => call(pagesApi, env, body, headers);
let n = 0;
const newId = () => `id-${++n}-xxxxxxxx`;
const IMG = "aGVsbG8=";
const addPage = (env, extra = {}) => api(env, { op: "add", id: newId(), name: "p.png", created: Date.now() + n, image: IMG, ...extra });
const pageIn = (sync, id) => sync.data.pages.find((p) => p.id === id);
const sample = {
  page_description: "Math quiz",
  notes: "",
  page_context: "Quiz about multiplication.",
  answers: [
    { question: "1", answer: "56", kind: "text", x: 500, y: 200, width: 200, height: 40, confidence: "high" },
    { question: "2", answer: "True", kind: "check", x: 100, y: 600, width: 30, height: 30, confidence: "medium" },
    { question: "3", answer: "", kind: "text", x: 1, y: 1, width: 1, height: 1, confidence: "low" }, // dropped: empty
  ],
};
const fakeAI = (impl) => ({ calls: [], async run(model, input) { this.calls.push({ model, input }); return impl(input, this.calls.length); } });

// Upload a page, let the background run, and return it as a device would see it.
async function fillAndSync(env, g, extra) {
  const add = await addPage(env, extra);
  await g.runAlarm();
  const sync = await api(env, { op: "sync", since: 0 });
  return { add, page: add.data.page && pageIn(sync, add.data.page.id), sync };
}

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };
const quiet = console.error; console.error = () => {}; console.warn = () => {};

// ---------- passwords ----------
await test("unlock: right, wrong, kill, unconfigured", async () => {
  const { env } = makeEnv({ AI: {} });
  const ok = await call(unlock, env, { password: "test-pass" });
  assert.equal(ok.data.aiConfigured, true); assert.equal(ok.data.epoch, 1);
  assert.equal((await call(unlock, env, { password: "nope" })).status, 401);
  const k = await call(unlock, env, { password: "test-kill" });
  assert.equal(k.status, 500); assert.equal(k.data.reset, true); assert.equal(k.data.error, "Internal Server Error");
  assert.equal((await call(unlock, {}, { password: "x" })).status, 503);
});

await test("pages API rejects missing or wrong password (kill password included)", async () => {
  const { env } = makeEnv();
  assert.equal((await api(env, { op: "sync", since: 0 }, {})).status, 401);
  assert.equal((await api(env, { op: "sync", since: 0 }, { "x-app-password": "test-kill" })).status, 401);
});

// ---------- global pages ----------
await test("a page added on one device appears on every device, with its image", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  const { add } = await fillAndSync(env, g);
  assert.equal(add.status, 200);
  assert.equal(add.data.page.status, "waiting");
  // "Another device" syncing from scratch:
  const other = await api(env, { op: "sync", since: 0 });
  const p = pageIn(other, add.data.page.id);
  assert.equal(p.status, "done"); assert.equal(p.answers.length, 5);
  assert.equal((await api(env, { op: "image", id: p.id })).data.image, IMG);
  assert.equal(p.instructions, undefined, "private fields aren't sent");
});

await test("filling happens in the background with no device connected", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const add = await addPage(env);
  assert.equal(g.alarmSet(), true, "background work scheduled");
  // every device is closed now; the alarm fires on its own
  await g.runAlarm();
  const p = pageIn(await api(env, { op: "sync", since: 0 }), add.data.page.id);
  assert.equal(p.status, "done"); assert.equal(p.answers.length, 2);
  assert.equal(p.context, "Quiz about multiplication.");
});

await test("sync only sends what changed since the device's last version", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  const { sync } = await fillAndSync(env, g);
  const v = sync.data.version;
  const none = await api(env, { op: "sync", since: v });
  assert.deepEqual([none.data.pages.length, none.data.deleted.length], [0, 0]);
  const b = await addPage(env);
  const changed = await api(env, { op: "sync", since: v });
  assert.deepEqual(changed.data.pages.map((p) => p.id), [b.data.page.id]);
});

await test("edits on one device show on the others (and are cleaned up)", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  const { page, sync } = await fillAndSync(env, g);
  const answers = [{ question: "1", answer: "EDITED", kind: "bogus", x: 2, y: -1, w: 0.2, h: 0.05, extra: "dropped" }];
  assert.equal((await api(env, { op: "update", id: page.id, answers })).status, 200);
  const after = await api(env, { op: "sync", since: sync.data.version });
  const p = pageIn(after, page.id);
  assert.deepEqual(p.answers, [{ question: "1", answer: "EDITED", kind: "text", x: 1, y: 0, w: 0.2, h: 0.05 }]);
});

await test("deleting a page removes it everywhere; Remove all clears everything", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  const { page, sync } = await fillAndSync(env, g);
  await api(env, { op: "delete", id: page.id });
  const after = await api(env, { op: "sync", since: sync.data.version });
  assert.deepEqual(after.data.deleted, [page.id]);
  assert.equal((await api(env, { op: "image", id: page.id })).status, 404);
  await addPage(env); await addPage(env);
  await api(env, { op: "clear" });
  assert.equal((await api(env, { op: "sync", since: 0 })).data.pages.length, 0);
});

await test("re-uploading the same page (retry) doesn't add or charge twice", async () => {
  const { env } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  const id = newId();
  const a = await api(env, { op: "add", id, name: "a", created: 1, image: IMG });
  const b = await api(env, { op: "add", id, name: "a", created: 1, image: IMG });
  assert.equal(a.data.remaining, 4); assert.equal(b.data.remaining, 4);
  assert.equal((await api(env, { op: "sync", since: 0 })).data.pages.length, 1);
});

await test("a page deleted while being filled isn't brought back", async () => {
  const { env, g } = makeEnv();
  let release;
  env.AI = fakeAI(() => new Promise((r) => { release = () => r({ response: sample }); }));
  const add = await addPage(env);
  const running = g.runAlarm();
  await new Promise((r) => setTimeout(r, 10));
  await api(env, { op: "delete", id: add.data.page.id });
  release(); await running;
  assert.equal((await api(env, { op: "sync", since: 0 })).data.pages.length, 0);
});

await test("re-run fills the page again", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI((_, i) => ({ response: i === 1 ? "garbage" : sample }));
  const { page } = await fillAndSync(env, g);
  assert.equal(page.status, "error");
  const r = await api(env, { op: "rerun", id: page.id });
  assert.equal(r.data.page.status, "waiting");
  await g.runAlarm();
  assert.equal(pageIn(await api(env, { op: "sync", since: 0 }), page.id).status, "done");
});

await test("stuck 'running' page is retried", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  const add = await addPage(env);
  const key = `page:${add.data.page.id}`;
  g.data.set(key, { ...g.data.get(key), status: "running", startedAt: Date.now() - 11 * 60 * 1000 });
  await g.runAlarm();
  assert.equal(pageIn(await api(env, { op: "sync", since: 0 }), add.data.page.id).status, "done");
});

// ---------- linked pages ----------
await test("linked pages run in order on the server and page 2 gets page 1's context", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI((input, i) => ({ response: { ...sample, page_context: `context of call ${i}` } }));
  const batch = "batch-aaaaaaaa";
  const p2 = await addPage(env, { link: { batch, index: 1 }, created: 2 });
  const p1 = await addPage(env, { link: { batch, index: 0 }, created: 1 });
  await g.runAlarm();
  assert.equal(env.AI.calls.length, 2);
  const firstText = env.AI.calls[0].input.messages[1].content[0].text;
  const secondText = env.AI.calls[1].input.messages[1].content[0].text;
  assert.doesNotMatch(firstText, /EARLIER PAGES/, "page 1 ran first");
  assert.match(secondText, /--- Page 1 ---/); assert.match(secondText, /context of call 1/); assert.match(secondText, /Q: 1 → A: 56/);
  const s = await api(env, { op: "sync", since: 0 });
  assert.equal(pageIn(s, p1.data.page.id).status, "done"); assert.equal(pageIn(s, p2.data.page.id).status, "done");
});

// ---------- kill password ----------
await test("kill password anywhere wipes every page and tells every device", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  await fillAndSync(env, g);
  const a = await addPage(env);
  await api(env, { op: "ask", id: a.data.page.id, askId: newId(), question: "hi?" });
  const before = await api(env, { op: "sync", since: 0 });
  assert.equal(before.data.epoch, 1);
  await call(unlock, env, { password: "test-kill" });
  assert.equal([...g.data.keys()].filter((k) => /^(page|img|del):/.test(k)).length, 0, "nothing left on the server");
  const after = await api(env, { op: "sync", since: before.data.version });
  assert.equal(after.data.epoch, 2, "wipe counter changed, so every device wipes itself");
  assert.equal((await api(env, { op: "sync", since: 0 })).data.pages.length, 0);
  assert.equal((await call(unlock, env, { password: "test-pass" })).data.epoch, 2);
  await g.runAlarm(); // queued work for wiped pages does nothing
  assert.equal((await api(env, { op: "sync", since: 0 })).data.pages.length, 0);
});

// ---------- ask about this page ----------
await test("ask: your own question is answered in the background and synced", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  env.AI = fakeAI((input) => (input.response_format ? { response: sample } : { response: "Multiply 7 by 8 to get 56." }));
  const { page } = await fillAndSync(env, g);
  await api(env, { op: "update", id: page.id, answers: [{ question: "1. What is 7 × 8?", answer: "54", kind: "text", x: 0, y: 0, w: 0.1, h: 0.1 }] });
  const askId = newId();
  const r = await api(env, { op: "ask", id: page.id, askId, question: "Is my answer to 1 right?" });
  assert.equal(r.data.remaining, 3, "the page and the question each count as 1");
  await g.runAlarm();
  const ask = pageIn(await api(env, { op: "sync", since: 0 }), page.id).asks[0];
  assert.deepEqual([ask.status, ask.answer], ["done", "Multiply 7 by 8 to get 56."]);
  const askCall = env.AI.calls[1].input;
  assert.equal(askCall.response_format, undefined, "plain text, not JSON mode");
  assert.match(askCall.messages[1].content[0].text, /Question about this page: Is my answer to 1 right\?/);
  assert.match(askCall.messages[1].content[0].text, /Q: 1\. What is 7 × 8\? → A: 54/);
  await api(env, { op: "deleteAsk", id: page.id, askId });
  assert.equal(pageIn(await api(env, { op: "sync", since: 0 }), page.id).asks.length, 0);
});

await test("ask: empty or too-long question rejected", async () => {
  const { env } = makeEnv();
  const a = await addPage(env);
  assert.equal((await api(env, { op: "ask", id: a.data.page.id, askId: newId(), question: "  " })).status, 400);
  assert.equal((await api(env, { op: "ask", id: a.data.page.id, askId: newId(), question: "x".repeat(501) })).status, 400);
});

await test("ask: works with Ollama as plain text", async () => {
  let got;
  const server = http.createServer((rq, rs) => {
    let b = ""; rq.on("data", (c) => (b += c));
    rq.on("end", () => { got = JSON.parse(b); rs.end(JSON.stringify({ message: { content: got.format ? JSON.stringify(sample) : "Because Mia was scared." } })); });
  }).listen(0);
  const { env, g } = makeEnv({ OLLAMA_URL: `http://127.0.0.1:${server.address().port}` });
  const { page } = await fillAndSync(env, g);
  await api(env, { op: "ask", id: page.id, askId: newId(), question: "Why did Mia hide?" });
  await g.runAlarm();
  server.close();
  assert.equal(pageIn(await api(env, { op: "sync", since: 0 }), page.id).asks[0].answer, "Because Mia was scared.");
  assert.equal(got.format, undefined);
});

// ---------- validation ----------
await test("rejects bad ids, links, oversized images and unknown operations", async () => {
  const { env } = makeEnv();
  assert.equal((await api(env, { op: "add", id: "x", image: IMG })).status, 400);
  assert.equal((await api(env, { op: "add", id: newId(), image: IMG, link: { batch: "b", index: -1 } })).status, 400);
  assert.equal((await api(env, { op: "add", id: newId(), image: "a".repeat(2_000_000) })).status, 413);
  assert.equal((await api(env, { op: "nope" })).status, 400);
  assert.equal((await api(env, { op: "update", id: newId(), answers: [] })).status, 404);
});

// ---------- AI handling ----------
await test("ai: Workers AI object response, 0-1000 scale, image sent as data URL", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const { page } = await fillAndSync(env, g, { instructions: "My name is Sam" });
  const a = page.answers[0];
  assert.deepEqual([a.x, a.y, a.w, a.h], [0.5, 0.2, 0.2, 0.04]);
  const input = env.AI.calls[0].input;
  assert.equal(input.messages[1].content[1].type, "image_url");
  assert.match(input.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,aGVsbG8=$/);
  assert.equal(input.response_format.type, "json_schema");
  assert.match(input.messages[1].content[0].text, /My name is Sam/);
});

await test("ai: string response in code fences, percent scale", async () => {
  const { env, g } = makeEnv();
  const pct = { ...sample, answers: [{ ...sample.answers[0], x: 50, y: 20, width: 20, height: 4 }] };
  env.AI = fakeAI(() => ({ response: "Here you go:\n```json\n" + JSON.stringify(pct) + "\n```" }));
  assert.equal((await fillAndSync(env, g)).page.answers[0].x, 0.5);
});

await test("ai: retries without JSON mode when it errors", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI((input) => { if (input.response_format) throw new Error("unsupported"); return { response: JSON.stringify(sample) }; });
  assert.equal((await fillAndSync(env, g)).page.status, "done");
  assert.equal(env.AI.calls.length, 2);
});

await test("ai: free allowance message, and the page is refunded", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  env.AI = fakeAI(() => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); });
  const { page, sync } = await fillAndSync(env, g);
  assert.equal(page.status, "error"); assert.match(page.error, /free AI allowance/);
  assert.equal(sync.data.remaining, 5);
});

await test("ai: garbage output gives a friendly error", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: "I cannot see the image." }));
  const { page } = await fillAndSync(env, g);
  assert.equal(page.status, "error"); assert.match(page.error, /didn't return usable answers/);
});

await test("ai: Ollama provider", async () => {
  let got;
  const server = http.createServer((rq, rs) => {
    let b = ""; rq.on("data", (c) => (b += c));
    rq.on("end", () => { got = JSON.parse(b); rs.end(JSON.stringify({ message: { content: JSON.stringify(sample) } })); });
  }).listen(0);
  const { env, g } = makeEnv({ OLLAMA_URL: `http://127.0.0.1:${server.address().port}/` });
  const { page } = await fillAndSync(env, g);
  server.close();
  assert.equal(page.answers.length, 2);
  assert.equal(got.model, "qwen2.5vl:7b"); assert.deepEqual(got.messages[1].images, [IMG]); assert.equal(got.stream, false);
});

// ---------- limits ----------
await test("limits: daily cap, failed pages refunded, AI not called once capped", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "2" });
  const u = await call(unlock, env, { password: "test-pass" });
  assert.deepEqual([u.data.used, u.data.limit, u.data.remaining], [0, 2, 2]);
  env.AI = fakeAI(() => ({ response: "nonsense" }));
  assert.equal((await fillAndSync(env, g)).sync.data.remaining, 2, "failed page refunded");
  env.AI = fakeAI(() => ({ response: sample }));
  await fillAndSync(env, g); await fillAndSync(env, g);
  const capped = await fillAndSync(env, g);
  assert.equal(capped.page.status, "error"); assert.match(capped.page.error, /Daily limit reached \(2 pages\)/);
  assert.equal(env.AI.calls.length, 2, "AI not called once the cap is hit");
  assert.equal((await api(env, { op: "ask", id: capped.page.id, askId: newId(), question: "q?" })).status, 429);
});

await test("limits: unlock returns idle and upload settings", async () => {
  const { env } = makeEnv({ IDLE_LOCK_MINUTES: "2", MAX_PAGES_PER_UPLOAD: "3" });
  const { data } = await call(unlock, env, { password: "test-pass" });
  assert.equal(data.idleMinutes, 2); assert.equal(data.maxPagesPerUpload, 3);
});

console.error = quiet;
console.log(`\n${passed} tests passed`);
