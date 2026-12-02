// POST /api/fill (routed from src/worker.js)
// Body (JSON): { image: <base64 JPEG>, instructions?: string,
//               previousPages?: [{ page, context, answers: [{ question, answer }] }] }
// Header: x-app-password: <APP_PASSWORD>
//
// AI providers (both free):
//   1. Cloudflare Workers AI (default). Needs the AI binding (wrangler.toml [ai]).
//      Free plan: 10,000 neurons per day. No API key.
//   2. Ollama on your own computer. Set OLLAMA_URL (a public https URL to your
//      Ollama server, e.g. from a Cloudflare Tunnel). Optional OLLAMA_MODEL.
//
// Environment (Cloudflare dashboard → Settings → Variables and Secrets):
//   APP_PASSWORD     (secret, required)
//   KILL_PASSWORD    (secret, optional) see src/auth.js
//   AI_MODEL         (optional) Workers AI model, default @cf/meta/llama-4-scout-17b-16e-instruct
//   OLLAMA_URL       (optional) use Ollama instead of Workers AI
//   OLLAMA_MODEL     (optional) default qwen2.5vl:7b
//   MOCK             (optional) "1" returns sample answers without calling any AI

import { checkPassword, json, penalty } from "./auth.js";
import { guard } from "./guard.js";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_WORKERS_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const DEFAULT_OLLAMA_MODEL = "qwen2.5vl:7b";

// Coordinates use a 0–1000 scale on both axes, independent of image size.
const SCHEMA = {
  type: "object",
  properties: {
    page_description: { type: "string" },
    notes: { type: "string" },
    page_context: { type: "string" },
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          answer: { type: "string" },
          kind: { type: "string", enum: ["text", "check", "circle"] },
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["question", "answer", "kind", "x", "y", "width", "height", "confidence"],
      },
    },
  },
  required: ["page_description", "notes", "page_context", "answers"],
};

function systemPrompt() {
  const today = new Date().toISOString().slice(0, 10);
  return `You fill out pages: worksheets, homework, quizzes, forms, questionnaires.
You receive a photo or scan of one page. Find every question or field that expects an answer, answer it, and say where on the page the answer should be written.

COORDINATES: use a 0-1000 scale. x=0 is the left edge of the image, x=1000 the right edge; y=0 is the top, y=1000 the bottom. (x, y) is the top-left corner of the answer box; width and height are on the same scale.

Placement rules:
- Blank line: the box spans the line and sits just above it (bottom of box = the line), about one text line tall.
- Empty box or table cell: the box is the inside of that box or cell.
- Open-response area: the box covers that whole empty area.
- No designated space: use empty space right after or below the question, never over printed text.
- Multiple choice with checkboxes or bubbles: kind "check", box tightly around the chosen option's checkbox.
- "Circle the answer", or choices without boxes: kind "circle", box tightly around the chosen option's text.

Answer rules:
- Answer correctly and concisely, like a strong student writing on the page.
- Read the WHOLE page before answering. Questions often depend on other parts of it: a reading passage, story, table, chart, diagram, word bank, example, or an earlier answer ("use your answer to 2a"). Use that information, and keep linked answers consistent.
- Keep each answer short enough to fit its box.
- Leave out personal details you cannot know (name, birthday, signature) unless the user's instructions give them; mention skipped items in "notes". For a date field use ${today}.
- One entry per answer location; parts a, b, c get separate entries. Reading order.

Also write "page_context": a short summary (max ~1200 characters) of anything on this page that LATER pages might need, such as a reading passage or story (key facts, names, events), table or chart data, definitions, word banks, and your key answers. Use "" if nothing.

If earlier pages of the same worksheet are given as text, use them for questions that refer back to them, and keep your answers consistent with the earlier answers.

Reply with ONLY a JSON object, no other text, in exactly this shape:
{"page_description": "one sentence", "notes": "", "page_context": "", "answers": [{"question": "1. ...", "answer": "...", "kind": "text", "x": 0, "y": 0, "width": 0, "height": 0, "confidence": "high"}]}`;
}

// ---------- Parsing / validation ----------
function extractJson(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try { return JSON.parse(text); } catch { /* fall through */ }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* fall through */ }
  }
  return null;
}

const num = (v) => (typeof v === "number" ? v : parseFloat(v));
const clamp01 = (v) => Math.min(1, Math.max(0, v));

function normalize(data) {
  const list = Array.isArray(data?.answers) ? data.answers : [];
  // Some models answer in 0–1 or percentages despite instructions; detect the scale.
  const maxCoord = Math.max(0, ...list.flatMap((a) => [num(a?.x) + num(a?.width), num(a?.y) + num(a?.height)]).filter(Number.isFinite));
  const scale = maxCoord <= 1.5 ? 1 : maxCoord <= 100.5 ? 100 : 1000;
  const answers = [];
  for (const a of list) {
    const answer = String(a?.answer ?? "").trim();
    const [x, y, w, h] = [a?.x, a?.y, a?.width, a?.height].map((v) => num(v) / scale);
    if (!answer || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    answers.push({
      question: String(a.question ?? "").slice(0, 200),
      answer,
      kind: ["text", "check", "circle"].includes(a.kind) ? a.kind : "text",
      confidence: ["high", "medium", "low"].includes(a.confidence) ? a.confidence : undefined,
      x: clamp01(x),
      y: clamp01(y),
      w: Math.max(0.01, Math.min(1 - clamp01(x), w)),
      h: Math.max(0.01, Math.min(1 - clamp01(y), h)),
    });
  }
  return {
    page_description: String(data?.page_description ?? ""),
    notes: String(data?.notes ?? ""),
    page_context: String(data?.page_context ?? "").slice(0, 2000),
    answers,
  };
}

// ---------- Providers ----------
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function runWorkersAI(env, image, userText) {
  if (!env.AI) throw httpError(500, "Workers AI is not connected. Add the AI binding (see README).");
  const model = env.AI_MODEL || DEFAULT_WORKERS_MODEL;
  const base = {
    messages: [
      { role: "system", content: systemPrompt() },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image}` } },
        ],
      },
    ],
    max_tokens: 4096,
    temperature: 0.2,
  };
  let out;
  try {
    out = await env.AI.run(model, { ...base, response_format: { type: "json_schema", json_schema: SCHEMA } });
  } catch (err) {
    // Some models reject JSON mode; retry once as plain text.
    console.warn("[fill] JSON mode failed, retrying without it:", err?.message);
    out = await env.AI.run(model, base);
  }
  return { raw: out?.response ?? out, model };
}

async function runOllama(env, image, userText) {
  const model = env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL;
  const url = env.OLLAMA_URL.replace(/\/+$/, "") + "/api/chat";
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: SCHEMA,
        options: { temperature: 0.2, num_ctx: 8192 },
        messages: [
          { role: "system", content: systemPrompt() },
          { role: "user", content: userText, images: [image] },
        ],
      }),
    });
  } catch {
    throw httpError(502, "Can't reach Ollama. Is your computer on and the tunnel running?");
  }
  if (!res.ok) throw httpError(502, `Ollama returned ${res.status}. Check OLLAMA_URL and that the model is pulled.`);
  const data = await res.json();
  return { raw: data?.message?.content, model };
}

function mockResult() {
  return {
    page_description: "Sample answers (MOCK=1, no AI was called)",
    notes: "Mock mode is on, so these are placeholder answers to try the editor with.",
    page_context: "Mock summary of this page.",
    answers: [
      { question: "1. What is 7 × 8?", answer: "56", kind: "text", confidence: "high", x: 0.55, y: 0.18, w: 0.25, h: 0.04 },
      { question: "2. Capital of France", answer: "Paris", kind: "text", confidence: "high", x: 0.55, y: 0.28, w: 0.3, h: 0.04 },
      { question: "3. Explain photosynthesis", answer: "Plants use sunlight, water and carbon dioxide to make glucose and release oxygen.", kind: "text", confidence: "high", x: 0.1, y: 0.42, w: 0.8, h: 0.12 },
      { question: "4. True or false", answer: "True", kind: "check", confidence: "medium", x: 0.2, y: 0.65, w: 0.03, h: 0.025 },
      { question: "5. Circle the noun", answer: "dog", kind: "circle", confidence: "low", x: 0.5, y: 0.75, w: 0.08, h: 0.035 },
    ],
  };
}

// Earlier pages of a linked batch, sent by the browser as text (no images).
const MAX_PREVIOUS_CHARS = 8000;
function formatPreviousPages(list) {
  if (!Array.isArray(list) || !list.length) return "";
  const parts = [];
  for (const p of list.slice(-10)) {
    const n = Number.isFinite(+p?.page) ? +p.page : "?";
    const lines = [`--- Page ${n} ---`];
    if (p?.context) lines.push(`Summary: ${String(p.context).slice(0, 2000)}`);
    const answers = Array.isArray(p?.answers) ? p.answers.slice(0, 60) : [];
    for (const a of answers) lines.push(`Q: ${String(a?.question ?? "").slice(0, 200)} → A: ${String(a?.answer ?? "").slice(0, 400)}`);
    parts.push(lines.join("\n"));
  }
  let text = parts.join("\n");
  if (text.length > MAX_PREVIOUS_CHARS) text = "…" + text.slice(-MAX_PREVIOUS_CHARS);
  return `\n\nEARLIER PAGES of this same worksheet (already answered; use them for questions that refer back):\n${text}`;
}

// ---------- Handler ----------
export async function onRequestPost({ request, env }) {
  const auth = await checkPassword(env, request.headers.get("x-app-password"));
  if (auth !== "ok") {
    if (auth !== "unconfigured") await penalty();
    return json({ error: "Locked. Reload the page and enter the password." }, 401);
  }

  const body = await request.json().catch(() => null);
  const { image, instructions, previousPages } = body ?? {};
  if (typeof image !== "string" || !image) return json({ error: "Missing image." }, 400);
  if (image.length * 0.75 > MAX_IMAGE_BYTES) return json({ error: "Image is too large (over 8 MB)." }, 413);

  // Daily page cap + one-device rule (see guard.js). Reserve a page now;
  // give it back if filling fails.
  const device = request.headers.get("x-device-id") || "";
  const slot = await guard(env, "reserve", device);
  if (!slot.ok && slot.reason === "other-device") {
    return json({ error: "This app is being used on another device." }, 423);
  }
  if (!slot.ok && slot.reason === "limit") {
    return json({ error: `Daily limit reached (${slot.limit} pages). It resets at 00:00 UTC.`, ...usage(slot) }, 429);
  }
  if (!slot.ok) return json({ error: "Couldn't check today's page limit." }, 500);

  const res = await fillPage(env, image, instructions, previousPages);
  if (res.status === 200) {
    const result = await res.json();
    return json({ ...result, ...usage(slot) });
  }
  const back = await guard(env, "refund", device).catch(() => slot);
  const failure = await res.json();
  return json({ ...failure, ...usage(back) }, res.status);
}

const usage = (g) => ({ used: g.used, limit: g.limit, remaining: g.remaining });

async function fillPage(env, image, instructions, previousPages) {
  if (env.MOCK === "1") return json(mockResult());

  const userText =
    "Fill out this page. Reply with only the JSON object." +
    (typeof instructions === "string" && instructions.trim()
      ? `\n\nInstructions from the user (follow them; they may include personal details to fill in):\n${instructions.trim().slice(0, 2000)}`
      : "") +
    formatPreviousPages(previousPages);

  try {
    const { raw, model } = env.OLLAMA_URL
      ? await runOllama(env, image, userText)
      : await runWorkersAI(env, image, userText);
    const data = extractJson(raw);
    if (!data) return json({ error: "The AI didn't return usable answers. Try Re-run, or a clearer photo." }, 502);
    return json({ ...normalize(data), model });
  } catch (err) {
    console.error("[fill]", err);
    if (err.status) return json({ error: err.message }, err.status);
    const msg = String(err?.message || "");
    if (/neuron|limit|quota|429|capacity/i.test(msg)) {
      return json({ error: "Today's free AI allowance is used up (resets at 00:00 UTC). Try again tomorrow." }, 429);
    }
    return json({ error: `AI error: ${msg.slice(0, 300) || "unknown"}` }, 502);
  }
}
