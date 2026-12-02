// The AI step: one page image in, answers + boxes out.
// Used by the background queue in guard.js.
//
// AI providers (both free):
//   1. Cloudflare Workers AI (default). Needs the AI binding (wrangler.toml [ai]).
//      Free plan: 10,000 neurons per day. No API key.
//   2. Ollama on your own computer. Set OLLAMA_URL (a public https URL to your
//      Ollama server, e.g. from a Cloudflare Tunnel). Optional OLLAMA_MODEL.
//
// Variables: AI_MODEL, OLLAMA_URL, OLLAMA_MODEL, MOCK ("1" = sample answers),
//            MOCK_DELAY_MS (testing: how long mock answers take)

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

// opts.system: system prompt; opts.json: ask for the answers JSON (fill) or plain text (ask)
async function runWorkersAI(env, image, userText, opts = { system: systemPrompt(), json: true, maxTokens: 4096 }) {
  if (!env.AI) throw httpError(500, "Workers AI is not connected. Add the AI binding (see README).");
  const model = env.AI_MODEL || DEFAULT_WORKERS_MODEL;
  const base = {
    messages: [
      { role: "system", content: opts.system },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image}` } },
        ],
      },
    ],
    max_tokens: opts.maxTokens,
    temperature: 0.2,
  };
  if (!opts.json) {
    const out = await env.AI.run(model, base);
    return { raw: out?.response ?? out, model };
  }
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

async function runOllama(env, image, userText, opts = { system: systemPrompt(), json: true }) {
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
        ...(opts.json ? { format: SCHEMA } : {}),
        options: { temperature: 0.2, num_ctx: 8192 },
        messages: [
          { role: "system", content: opts.system },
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

// Runs the AI for one page. Returns the cleaned-up result, or throws an
// Error with .status and .publicMessage (safe to show the user).
export async function runAI(env, payload = {}) {
  if (payload.kind === "ask") return runAsk(env, payload);
  const { image, instructions, previousPages } = payload;
  if (env.MOCK === "1") {
    await mockDelay(env);
    return mockResult();
  }

  const userText =
    "Fill out this page. Reply with only the JSON object." +
    (typeof instructions === "string" && instructions.trim()
      ? `\n\nInstructions from the user (follow them; they may include personal details to fill in):\n${instructions.trim().slice(0, 2000)}`
      : "") +
    formatPreviousPages(previousPages);

  const { raw, model } = await callProvider(env, image, userText);
  const data = extractJson(raw);
  if (!data) throw publicError(502, "The AI didn't return usable answers. Try Re-run, or a clearer photo.");
  return { ...normalize(data), model };
}

const mockDelay = async (env) => {
  const ms = parseInt(env.MOCK_DELAY_MS || "0", 10);
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
};

// Calls Workers AI or Ollama; turns failures into user-friendly errors.
async function callProvider(env, image, userText, opts) {
  try {
    return env.OLLAMA_URL
      ? await runOllama(env, image, userText, opts)
      : await runWorkersAI(env, image, userText, opts);
  } catch (err) {
    console.error("[ai]", err);
    if (err.status) throw publicError(err.status, err.message);
    const msg = String(err?.message || "");
    if (/neuron|limit|quota|429|capacity/i.test(msg)) {
      throw publicError(429, "Today's free AI allowance is used up (resets at 00:00 UTC). Try again tomorrow.");
    }
    throw publicError(502, `AI error: ${msg.slice(0, 300) || "unknown"}`);
  }
}

// ---------- "Ask about this page": the user's own question ----------
const ASK_SYSTEM = `You help a student with one page (a worksheet, homework, quiz or form), shown as an image.
Answer the user's question about this page. Use what is on the page; if the page doesn't contain what's needed, say so and answer from general knowledge.
Be clear and concise: a short paragraph, or short numbered steps for working. Plain text only, no markdown headings.`;

async function runAsk(env, { image, question, pageAnswers }) {
  const q = String(question || "").trim().slice(0, 500);
  if (!q) throw publicError(400, "The question is empty.");
  if (env.MOCK === "1") {
    await mockDelay(env);
    return { question: q, answer: `Sample answer to: "${q}" (MOCK=1, no AI was called).` };
  }
  const answers = Array.isArray(pageAnswers) ? pageAnswers.slice(0, 60) : [];
  const userText =
    `Question about this page: ${q}` +
    (answers.length
      ? `\n\nAnswers currently written on the page (they may contain mistakes):\n` +
        answers.map((a) => `Q: ${String(a?.question ?? "").slice(0, 200)} → A: ${String(a?.answer ?? "").slice(0, 400)}`).join("\n")
      : "");
  const { raw, model } = await callProvider(env, image, userText, { system: ASK_SYSTEM, json: false, maxTokens: 1024 });
  const answer = (typeof raw === "string" ? raw : JSON.stringify(raw ?? "")).trim();
  if (!answer) throw publicError(502, "The AI didn't answer. Try asking again.");
  return { question: q, answer: answer.slice(0, 4000), model };
}

function publicError(status, message) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}
