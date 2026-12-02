// Tests for the Worker API with fake AI backends and an in-memory Durable
// Object. No Cloudflare account needed. Run: npm test
import assert from "node:assert/strict";
import http from "node:http";
import { onRequestPost as fill } from "../src/fill.js";
import { onRequestPost as job } from "../src/job.js";
import { onRequestPost as unlock } from "../src/unlock.js";
import { Guard } from "../src/guard.js";

// ---------- helpers ----------
// In-memory stand-in for the GUARD Durable Object binding.
function fakeGuard(envRef) {
  const data = new Map();
  let alarmAt = null;
  const storage = {
    async get(k) { return structuredClone(data.get(k)); },
    async put(k, v) {
      if (typeof k === "object") for (const [a, b] of Object.entries(k)) data.set(a, structuredClone(b));
      else data.set(k, structuredClone(v));
    },
    async delete(k) { for (const key of [].concat(k)) data.delete(key); },
    async list({ prefix }) { return new Map([...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
    async getAlarm() { return alarmAt; },
    async setAlarm(t) { alarmAt = t; },
  };
  const obj = new Guard({ storage }, envRef);
  return {
    data,
    // Simulate Cloudflare firing the alarm.
    async runAlarm() { if (alarmAt == null) return; alarmAt = null; await obj.alarm(); },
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
const req = (body, headers = {}) =>
  new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const call = async (fn, env, body, headers) => {
  const res = await fn({ request: req(body, headers), env });
  return { status: res.status, data: await res.json() };
};
const H = { "x-app-password": "test-pass", "x-device-id": "dev-A" };
let n = 0;
const newJob = () => `job-${++n}-xxxxxxxx`;
const IMG = { image: "aGVsbG8=" };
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

// Queue a page, let the background alarm run, then collect the result.
async function fillAndWait(env, g, body = IMG, headers = H) {
  const jobId = newJob();
  const q = await call(fill, env, { jobId, ...body }, headers);
  if (q.status !== 202) return q;
  await g.runAlarm();
  return call(job, env, { jobId }, headers);
}

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };
const quiet = console.error; console.error = () => {}; console.warn = () => {};

// ---------- passwords ----------
await test("unlock: right, wrong, kill, unconfigured", async () => {
  const { env } = makeEnv({ AI: {} });
  assert.equal((await call(unlock, env, { password: "test-pass" }, H)).data.aiConfigured, true);
  assert.equal((await call(unlock, env, { password: "nope" }, H)).status, 401);
  const k = await call(unlock, env, { password: "test-kill" }, H);
  assert.equal(k.status, 500); assert.equal(k.data.reset, true); assert.equal(k.data.error, "Internal Server Error");
  assert.equal((await call(unlock, {}, { password: "x" })).status, 503);
});

await test("fill and job: reject missing or wrong password", async () => {
  const { env } = makeEnv();
  assert.equal((await call(fill, env, { jobId: newJob(), ...IMG }, { "x-device-id": "dev-A" })).status, 401);
  assert.equal((await call(fill, env, { jobId: newJob(), ...IMG }, { ...H, "x-app-password": "test-kill" })).status, 401);
  assert.equal((await call(job, env, { jobId: "abc" }, { "x-device-id": "dev-A" })).status, 401);
});

// ---------- background queue ----------
await test("queue: page is filled in the background and collected later", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const jobId = newJob();
  const q = await call(fill, env, { jobId, ...IMG }, H);
  assert.equal(q.status, 202); assert.equal(q.data.status, "queued");
  assert.equal(g.alarmSet(), true, "alarm scheduled");
  assert.equal((await call(job, env, { jobId }, H)).data.status, "queued");
  // The app is "closed" here: nothing else from the browser. The alarm runs anyway.
  await g.runAlarm();
  const r = await call(job, env, { jobId }, H);
  assert.equal(r.data.status, "done");
  assert.equal(r.data.result.answers.length, 2);
  assert.equal(g.data.get(`job:${jobId}`).payload, null, "image deleted from the server once processed");
  // ack removes the result
  assert.equal((await call(job, env, { jobId, ack: true }, H)).status, 200);
  assert.equal((await call(job, env, { jobId }, H)).status, 404);
});

await test("queue: re-sending the same job doesn't charge twice", async () => {
  const { env } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  const jobId = newJob();
  const a = await call(fill, env, { jobId, ...IMG }, H);
  const b = await call(fill, env, { jobId, ...IMG }, H);
  assert.equal(a.data.remaining, 4); assert.equal(b.data.remaining, 4);
});

await test("queue: stuck 'running' job is retried", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const jobId = newJob();
  await call(fill, env, { jobId, ...IMG }, H);
  const rec = g.data.get(`job:${jobId}`);
  g.data.set(`job:${jobId}`, { ...rec, status: "running", startedAt: Date.now() }); // e.g. the server restarted mid-run
  await g.runAlarm(); // the first alarm sees it as freshly started and leaves it alone…
  assert.equal((await call(job, env, { jobId }, H)).data.status, "running");
  const r2 = g.data.get(`job:${jobId}`);
  g.data.set(`job:${jobId}`, { ...r2, startedAt: Date.now() - 11 * 60 * 1000 });
  await call(fill, env, { jobId: newJob(), ...IMG }, H); // …a later alarm retries it
  await g.runAlarm();
  assert.equal((await call(job, env, { jobId }, H)).data.status, "done");
});

await test("queue: results older than 24h are deleted", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const old = await fillAndWait(env, g);
  assert.equal(old.data.status, "done");
  for (const [k, v] of g.data) if (k.startsWith("job:")) g.data.set(k, { ...v, created: Date.now() - 25 * 3600 * 1000 });
  await call(fill, env, { jobId: newJob(), ...IMG }, H);
  await g.runAlarm();
  assert.equal([...g.data.keys()].filter((k) => k.startsWith("job:")).length, 1);
});

await test("queue: kill password deletes every queued page and result", async () => {
  const { env, g } = makeEnv();
  await call(fill, env, { jobId: newJob(), ...IMG }, H);
  await call(fill, env, { jobId: newJob(), ...IMG }, H);
  assert.equal([...g.data.keys()].filter((k) => k.startsWith("job:")).length, 2);
  await call(unlock, env, { password: "test-kill" }, H);
  assert.equal([...g.data.keys()].filter((k) => k.startsWith("job:")).length, 0);
});

await test("queue: other device can't read results", async () => {
  const { env, g } = makeEnv({ MOCK: "1" });
  await call(unlock, env, { password: "test-pass" }, H);
  const jobId = newJob();
  await call(fill, env, { jobId, ...IMG }, H);
  await g.runAlarm();
  assert.equal((await call(job, env, { jobId }, { ...H, "x-device-id": "dev-B" })).status, 423);
});

await test("fill: rejects bad job id and oversized image", async () => {
  const { env } = makeEnv();
  assert.equal((await call(fill, env, { jobId: "x", ...IMG }, H)).status, 400);
  assert.equal((await call(fill, env, { jobId: newJob(), image: "a".repeat(1_900_000) }, H)).status, 413);
});

// ---------- AI handling ----------
await test("ai: Workers AI object response, 0-1000 scale, image sent as data URL", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const { data } = await fillAndWait(env, g);
  const a = data.result.answers[0];
  assert.deepEqual([a.x, a.y, a.w, a.h], [0.5, 0.2, 0.2, 0.04]);
  const msg = env.AI.calls[0].input.messages[1].content;
  assert.equal(msg[1].type, "image_url");
  assert.match(msg[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(env.AI.calls[0].input.response_format.type, "json_schema");
  assert.equal(data.result.page_context, "Quiz about multiplication.");
});

await test("ai: string response in code fences, percent scale", async () => {
  const { env, g } = makeEnv();
  const pct = { ...sample, answers: [{ ...sample.answers[0], x: 50, y: 20, width: 20, height: 4 }] };
  env.AI = fakeAI(() => ({ response: "Here you go:\n```json\n" + JSON.stringify(pct) + "\n```" }));
  assert.equal((await fillAndWait(env, g)).data.result.answers[0].x, 0.5);
});

await test("ai: retries without JSON mode when it errors", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI((input) => { if (input.response_format) throw new Error("unsupported"); return { response: JSON.stringify(sample) }; });
  assert.equal((await fillAndWait(env, g)).data.status, "done");
  assert.equal(env.AI.calls.length, 2);
});

await test("ai: daily free allowance message, and the page is refunded", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  env.AI = fakeAI(() => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); });
  const { data } = await fillAndWait(env, g);
  assert.equal(data.status, "error"); assert.match(data.error, /free AI allowance/);
  assert.equal(data.remaining, 5);
});

await test("ai: garbage output gives a friendly error", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: "I cannot see the image." }));
  const { data } = await fillAndWait(env, g);
  assert.equal(data.status, "error"); assert.match(data.error, /didn't return usable answers/);
});

await test("ai: Ollama provider", async () => {
  let got;
  const server = http.createServer((rq, rs) => {
    let b = ""; rq.on("data", (c) => (b += c));
    rq.on("end", () => { got = JSON.parse(b); rs.end(JSON.stringify({ message: { content: JSON.stringify(sample) } })); });
  }).listen(0);
  const { env, g } = makeEnv({ OLLAMA_URL: `http://127.0.0.1:${server.address().port}/` });
  const { data } = await fillAndWait(env, g);
  server.close();
  assert.equal(data.result.answers.length, 2);
  assert.equal(got.model, "qwen2.5vl:7b"); assert.deepEqual(got.messages[1].images, ["aGVsbG8="]); assert.equal(got.stream, false);
});

await test("ai: earlier pages are passed as text", async () => {
  const { env, g } = makeEnv();
  env.AI = fakeAI(() => ({ response: sample }));
  const previousPages = [{ page: 1, context: "Passage about Mia and a red key", answers: [{ question: "1. Who?", answer: "Mia" }] }];
  await fillAndWait(env, g, { ...IMG, previousPages });
  const text = env.AI.calls[0].input.messages[1].content[0].text;
  assert.match(text, /EARLIER PAGES/); assert.match(text, /--- Page 1 ---/);
  assert.match(text, /Passage about Mia/); assert.match(text, /Q: 1\. Who\? → A: Mia/);
  await fillAndWait(env, g);
  assert.doesNotMatch(env.AI.calls[1].input.messages[1].content[0].text, /EARLIER PAGES/);
});

// ---------- ask about this page ----------
await test("ask: your own question is answered from the page", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "5" });
  env.AI = fakeAI(() => ({ response: "Multiply 7 by 8 to get 56." }));
  const pageAnswers = [{ question: "1. What is 7 × 8?", answer: "54" }];
  const r = await fillAndWait(env, g, { kind: "ask", question: "Is my answer to 1 right?", pageAnswers, ...IMG });
  assert.equal(r.data.status, "done");
  assert.equal(r.data.result.answer, "Multiply 7 by 8 to get 56.");
  assert.equal(r.data.result.question, "Is my answer to 1 right?");
  assert.equal(r.data.remaining, 4, "an ask counts as one page");
  const call0 = env.AI.calls[0].input;
  assert.equal(call0.response_format, undefined, "plain text, not JSON mode");
  assert.match(call0.messages[0].content, /Answer the user's question about this page/);
  assert.match(call0.messages[1].content[0].text, /Question about this page: Is my answer to 1 right\?/);
  assert.match(call0.messages[1].content[0].text, /Q: 1\. What is 7 × 8\? → A: 54/);
  assert.equal(call0.messages[1].content[1].type, "image_url");
});

await test("ask: empty or too-long question rejected", async () => {
  const { env } = makeEnv();
  assert.equal((await call(fill, env, { jobId: newJob(), kind: "ask", question: "  ", ...IMG }, H)).status, 400);
  assert.equal((await call(fill, env, { jobId: newJob(), kind: "ask", question: "x".repeat(501), ...IMG }, H)).status, 400);
});

await test("ask: works with Ollama as plain text", async () => {
  let got;
  const server = http.createServer((rq, rs) => {
    let b = ""; rq.on("data", (c) => (b += c));
    rq.on("end", () => { got = JSON.parse(b); rs.end(JSON.stringify({ message: { content: "Because Mia was scared." } })); });
  }).listen(0);
  const { env, g } = makeEnv({ OLLAMA_URL: `http://127.0.0.1:${server.address().port}` });
  const r = await fillAndWait(env, g, { kind: "ask", question: "Why did Mia hide?", ...IMG });
  server.close();
  assert.equal(r.data.result.answer, "Because Mia was scared.");
  assert.equal(got.format, undefined);
});

// ---------- limits ----------
await test("limits: one device at a time, reset and kill free it", async () => {
  const { env } = makeEnv({ RESET_PASSWORD: "test-reset", AI: {} });
  const a = { "x-device-id": "device-A" }, b = { "x-device-id": "device-B" };
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, b)).status, 423);
  const r = await call(unlock, env, { password: "test-reset" }, b);
  assert.equal(r.status, 409); assert.equal(r.data.released, true);
  assert.equal((await call(unlock, env, { password: "test-pass" }, b)).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 423);
  assert.equal((await call(unlock, env, { password: "test-kill" }, b)).status, 500);
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200);
  assert.equal((await call(unlock, makeEnv().env, { password: "test-reset" }, a)).status, 401);
});

await test("limits: SINGLE_DEVICE=0 allows many devices", async () => {
  const { env } = makeEnv({ SINGLE_DEVICE: "0" });
  assert.equal((await call(unlock, env, { password: "test-pass" }, { "x-device-id": "A" })).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, { "x-device-id": "B" })).status, 200);
});

await test("limits: daily cap, failed pages refunded, other device blocked", async () => {
  const { env, g } = makeEnv({ DAILY_PAGE_LIMIT: "2" });
  const u = await call(unlock, env, { password: "test-pass" }, H);
  assert.deepEqual([u.data.used, u.data.limit, u.data.remaining], [0, 2, 2]);
  env.AI = fakeAI(() => ({ response: "nonsense" }));
  assert.equal((await fillAndWait(env, g)).data.remaining, 2, "failed page refunded");
  env.AI = fakeAI(() => ({ response: sample }));
  assert.equal((await fillAndWait(env, g)).data.remaining, 1);
  assert.equal((await fillAndWait(env, g)).data.remaining, 0);
  const capped = await call(fill, env, { jobId: newJob(), ...IMG }, H);
  assert.equal(capped.status, 429); assert.match(capped.data.error, /Daily limit reached \(2 pages\)/);
  assert.equal(env.AI.calls.length, 2, "AI not called once the cap is hit");
  assert.equal((await call(fill, env, { jobId: newJob(), ...IMG }, { ...H, "x-device-id": "dev-B" })).status, 423);
});

await test("limits: unlock returns idle and upload settings", async () => {
  const { env } = makeEnv({ IDLE_LOCK_MINUTES: "2", MAX_PAGES_PER_UPLOAD: "3" });
  const { data } = await call(unlock, env, { password: "test-pass" }, H);
  assert.equal(data.idleMinutes, 2); assert.equal(data.maxPagesPerUpload, 3);
});

console.error = quiet;
console.log(`\n${passed} tests passed`);
