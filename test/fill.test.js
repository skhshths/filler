// Tests for the API functions with fake AI backends. Run: npm test
import assert from "node:assert/strict";
import http from "node:http";
import { onRequestPost as fill } from "../src/fill.js";
import { onRequestPost as unlock } from "../src/unlock.js";
import { Guard } from "../src/guard.js";

// In-memory stand-in for a Durable Object binding.
function fakeGuardBinding() {
  const data = new Map();
  const storage = {
    async get(k) { return data.get(k); },
    async put(k, v) { if (typeof k === "object") for (const [a, b] of Object.entries(k)) data.set(a, b); else data.set(k, v); },
    async delete(k) { data.delete(k); },
  };
  const obj = new Guard({ storage });
  return { idFromName: () => "id", get: () => ({ fetch: (url, init) => obj.fetch(new Request("https://guard/", init)) }) };
}

const PW = { APP_PASSWORD: "test-pass", KILL_PASSWORD: "test-kill" };
const req = (body, headers = {}) =>
  new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const call = async (fn, env, body, headers) => {
  const res = await fn({ request: req(body, headers), env });
  return { status: res.status, data: await res.json() };
};
const authed = { "x-app-password": "test-pass" };
const IMG = { image: "aGVsbG8=" };
const sample = {
  page_description: "Math quiz",
  notes: "",
  answers: [
    { question: "1", answer: "56", kind: "text", x: 500, y: 200, width: 200, height: 40, confidence: "high" },
    { question: "2", answer: "True", kind: "check", x: 100, y: 600, width: 30, height: 30, confidence: "medium" },
    { question: "3", answer: "", kind: "text", x: 1, y: 1, width: 1, height: 1, confidence: "low" }, // dropped: empty
  ],
};
const fakeAI = (impl) => ({ calls: [], async run(model, input) { this.calls.push({ model, input }); return impl(input, this.calls.length); } });

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };

await test("unlock: right, wrong, kill, unconfigured", async () => {
  assert.equal((await call(unlock, { ...PW, AI: {} }, { password: "test-pass" })).data.aiConfigured, true);
  assert.equal((await call(unlock, PW, { password: "nope" })).status, 401);
  const k = await call(unlock, PW, { password: "test-kill" });
  assert.equal(k.status, 500); assert.equal(k.data.reset, true); assert.equal(k.data.error, "Internal Server Error");
  assert.equal((await call(unlock, {}, { password: "x" })).status, 503);
});

await test("fill: rejects missing or wrong password", async () => {
  assert.equal((await call(fill, PW, IMG)).status, 401);
  assert.equal((await call(fill, PW, IMG, { "x-app-password": "test-kill" })).status, 401);
});

await test("fill: Workers AI object response, 0-1000 scale", async () => {
  const AI = fakeAI(() => ({ response: sample }));
  const { status, data } = await call(fill, { ...PW, AI }, IMG, authed);
  assert.equal(status, 200);
  assert.equal(data.answers.length, 2);
  assert.deepEqual([data.answers[0].x, data.answers[0].y, data.answers[0].w, data.answers[0].h], [0.5, 0.2, 0.2, 0.04]);
  const msg = AI.calls[0].input.messages[1].content;
  assert.equal(msg[1].type, "image_url");
  assert.match(msg[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(AI.calls[0].input.response_format.type, "json_schema");
});

await test("fill: string response in code fences, percent scale", async () => {
  const pct = { ...sample, answers: [{ ...sample.answers[0], x: 50, y: 20, width: 20, height: 4 }] };
  const AI = fakeAI(() => ({ response: "Here you go:\n```json\n" + JSON.stringify(pct) + "\n```" }));
  const { data } = await call(fill, { ...PW, AI }, IMG, authed);
  assert.equal(data.answers[0].x, 0.5);
});

await test("fill: retries without JSON mode when it errors", async () => {
  const AI = fakeAI((input) => { if (input.response_format) throw new Error("unsupported"); return { response: JSON.stringify(sample) }; });
  const { status } = await call(fill, { ...PW, AI }, IMG, authed);
  assert.equal(status, 200); assert.equal(AI.calls.length, 2);
});

await test("fill: daily limit message", async () => {
  const AI = fakeAI(() => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); });
  const { status, data } = await call(fill, { ...PW, AI }, IMG, authed);
  assert.equal(status, 429); assert.match(data.error, /free AI allowance/);
});

await test("fill: garbage output gives a friendly error", async () => {
  const AI = fakeAI(() => ({ response: "I cannot see the image." }));
  assert.equal((await call(fill, { ...PW, AI }, IMG, authed)).status, 502);
});

await test("fill: Ollama provider", async () => {
  let got;
  const server = http.createServer((rq, rs) => {
    let b = ""; rq.on("data", (c) => (b += c));
    rq.on("end", () => { got = JSON.parse(b); rs.end(JSON.stringify({ message: { content: JSON.stringify(sample) } })); });
  }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { status, data } = await call(fill, { ...PW, OLLAMA_URL: url }, IMG, authed);
  server.close();
  assert.equal(status, 200); assert.equal(data.answers.length, 2);
  assert.equal(got.model, "qwen2.5vl:7b"); assert.deepEqual(got.messages[1].images, ["aGVsbG8="]); assert.equal(got.stream, false);
});

await test("fill: earlier pages are passed as text and page_context comes back", async () => {
  const AI = fakeAI(() => ({ response: { ...sample, page_context: "Story: Mia finds a red key." } }));
  const previousPages = [{ page: 1, context: "Passage about Mia and a red key", answers: [{ question: "1. Who?", answer: "Mia" }] }];
  const { data } = await call(fill, { ...PW, AI }, { ...IMG, previousPages }, authed);
  assert.equal(data.page_context, "Story: Mia finds a red key.");
  const text = AI.calls[0].input.messages[1].content[0].text;
  assert.match(text, /EARLIER PAGES/);
  assert.match(text, /--- Page 1 ---/);
  assert.match(text, /Passage about Mia/);
  assert.match(text, /Q: 1\. Who\? → A: Mia/);
  assert.equal(AI.calls[0].input.messages.length, 2, "still one image, no extra images");
});

await test("fill: no previous pages means no EARLIER PAGES section", async () => {
  const AI = fakeAI(() => ({ response: sample }));
  await call(fill, { ...PW, AI }, IMG, authed);
  assert.doesNotMatch(AI.calls[0].input.messages[1].content[0].text, /EARLIER PAGES/);
});

await test("limits: one device at a time, reset and kill free it", async () => {
  const env = { ...PW, RESET_PASSWORD: "test-reset", GUARD: fakeGuardBinding(), AI: {} };
  const a = { "x-device-id": "device-A" }, b = { "x-device-id": "device-B" };
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200, "same device again is fine");
  const blocked = await call(unlock, env, { password: "test-pass" }, b);
  assert.equal(blocked.status, 423); assert.match(blocked.data.error, /another device/);
  const r = await call(unlock, env, { password: "test-reset" }, b);
  assert.equal(r.status, 409); assert.equal(r.data.released, true);
  assert.equal((await call(unlock, env, { password: "test-pass" }, b)).status, 200, "B can use it after reset");
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 423, "now A is blocked");
  assert.equal((await call(unlock, env, { password: "test-kill" }, b)).status, 500);
  assert.equal((await call(unlock, env, { password: "test-pass" }, a)).status, 200, "kill freed the lock");
  // Wrong password with the reset password unset is just wrong
  assert.equal((await call(unlock, { ...PW, GUARD: fakeGuardBinding() }, { password: "test-reset" }, a)).status, 401);
});

await test("limits: SINGLE_DEVICE=0 allows many devices", async () => {
  const env = { ...PW, SINGLE_DEVICE: "0", GUARD: fakeGuardBinding() };
  assert.equal((await call(unlock, env, { password: "test-pass" }, { "x-device-id": "A" })).status, 200);
  assert.equal((await call(unlock, env, { password: "test-pass" }, { "x-device-id": "B" })).status, 200);
});

await test("limits: daily page cap, refunds failed pages, other device blocked", async () => {
  const env = { ...PW, DAILY_PAGE_LIMIT: "2", GUARD: fakeGuardBinding() };
  const h = { ...authed, "x-device-id": "A" };
  const u = await call(unlock, env, { password: "test-pass" }, { "x-device-id": "A" });
  assert.deepEqual([u.data.used, u.data.limit, u.data.remaining], [0, 2, 2]);
  // a failing AI call does not use up a page
  env.AI = fakeAI(() => ({ response: "nonsense" }));
  const bad = await call(fill, env, IMG, h);
  assert.equal(bad.status, 502); assert.equal(bad.data.remaining, 2);
  env.AI = fakeAI(() => ({ response: sample }));
  assert.equal((await call(fill, env, IMG, h)).data.remaining, 1);
  assert.equal((await call(fill, env, IMG, h)).data.remaining, 0);
  const capped = await call(fill, env, IMG, h);
  assert.equal(capped.status, 429); assert.match(capped.data.error, /Daily limit reached \(2 pages\)/);
  assert.equal(env.AI.calls.length, 2, "AI not called once the cap is hit");
  assert.equal((await call(fill, env, IMG, { ...authed, "x-device-id": "B" })).status, 423);
});

await test("limits: unlock returns idle and upload settings", async () => {
  const env = { ...PW, IDLE_LOCK_MINUTES: "2", MAX_PAGES_PER_UPLOAD: "3", GUARD: fakeGuardBinding() };
  const { data } = await call(unlock, env, { password: "test-pass" }, { "x-device-id": "A" });
  assert.equal(data.idleMinutes, 2); assert.equal(data.maxPagesPerUpload, 3);
});

console.log(`\n${passed} tests passed`);
