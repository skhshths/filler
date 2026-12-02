// Tests for the API functions with fake AI backends. Run: npm test
import assert from "node:assert/strict";
import http from "node:http";
import { onRequestPost as fill } from "../functions/api/fill.js";
import { onRequestPost as unlock } from "../functions/api/unlock.js";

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

console.log(`\n${passed} tests passed`);
