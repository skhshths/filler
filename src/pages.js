// POST /api/pages  { op, ... }   header: x-app-password
// Every device reads and changes the same pages through this endpoint.
//   sync      { since }                       what changed since version N (0 = all)
//   image     { id }                          a page's image (base64 JPEG)
//   add       { id, name, created, link, instructions, image }   upload + queue a page
//   update    { id, answers }                 save edits
//   rerun     { id, instructions }            fill the page again
//   ask       { id, askId, question }         your own question about the page
//   deleteAsk { id, askId }
//   delete    { id }                          remove one page (everywhere)
//   clear     {}                              remove all pages (everywhere)
import { checkPassword, json, penalty } from "./auth.js";
import { guard } from "./guard.js";

// Durable Object storage holds at most 2 MB per value; the browser keeps
// images well under this.
const MAX_IMAGE_CHARS = 1_900_000;
const ID = /^[\w-]{8,64}$/;

const usage = (g) => ({ used: g.used, limit: g.limit, remaining: g.remaining, epoch: g.epoch });
const bad = (msg) => json({ error: msg }, 400);
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const clamp01 = (v) => Math.min(1, Math.max(0, num(v)));
const str = (v, max) => String(v ?? "").slice(0, max);

export async function requireAuth(request, env) {
  const auth = await checkPassword(env, request.headers.get("x-app-password"));
  if (auth === "ok") return null;
  if (auth !== "unconfigured") await penalty();
  return json({ error: "Locked. Reload the page and enter the password." }, 401);
}

function cleanAnswers(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, 200).map((a) => ({
    question: str(a?.question, 300),
    answer: str(a?.answer, 4000),
    kind: ["text", "check", "circle"].includes(a?.kind) ? a.kind : "text",
    ...(["high", "medium", "low"].includes(a?.confidence) ? { confidence: a.confidence } : {}),
    ...(a?.askId ? { askId: str(a.askId, 64) } : {}),
    x: clamp01(a?.x), y: clamp01(a?.y),
    w: Math.max(0.005, clamp01(a?.w)), h: Math.max(0.005, clamp01(a?.h)),
  }));
}

function cleanLink(link) {
  if (!link) return null;
  if (!ID.test(String(link.batch)) || !Number.isInteger(link.index) || link.index < 0 || link.index > 100) return undefined;
  return { batch: link.batch, index: link.index };
}

function result(g, extra = {}) {
  if (g.ok) return json({ ...g, ...extra });
  if (g.reason === "limit") return json({ error: `Daily limit reached (${g.limit} pages). It resets at 00:00 UTC.`, ...usage(g) }, 429);
  if (g.reason === "missing") return json({ error: "That page was deleted." }, 404);
  if (g.reason === "no-guard") return json({ error: "Server is missing the GUARD Durable Object (see wrangler.toml)." }, 500);
  return json({ error: "Server error." }, 500);
}

export async function onRequestPost({ request, env }) {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const b = (await request.json().catch(() => null)) ?? {};
  const needId = ["image", "add", "update", "rerun", "ask", "deleteAsk", "delete"];
  if (needId.includes(b.op) && !ID.test(String(b.id))) return bad("Missing page id.");

  switch (b.op) {
    case "sync":
      return result(await guard(env, "sync", { since: Math.max(0, num(b.since)) }));

    case "image":
      return result(await guard(env, "image", { id: b.id }));

    case "add": {
      if (typeof b.image !== "string" || !b.image) return bad("Missing image.");
      if (b.image.length > MAX_IMAGE_CHARS) return json({ error: "Image is too large. Try a smaller photo." }, 413);
      const link = cleanLink(b.link);
      if (link === undefined) return bad("Bad page link.");
      const page = {
        id: b.id,
        name: str(b.name, 200) || "Page",
        created: num(b.created, Date.now()),
        link,
        instructions: str(b.instructions, 2000),
      };
      return result(await guard(env, "add", { page, image: b.image }));
    }

    case "update": {
      const answers = cleanAnswers(b.answers);
      if (!answers) return bad("Missing answers.");
      return result(await guard(env, "update", { id: b.id, answers }));
    }

    case "rerun":
      return result(await guard(env, "rerun", { id: b.id, instructions: typeof b.instructions === "string" ? str(b.instructions, 2000) : undefined }));

    case "ask": {
      if (!ID.test(String(b.askId))) return bad("Missing question id.");
      const question = String(b.question ?? "").trim();
      if (!question) return bad("Type a question first.");
      if (question.length > 500) return bad("Question is too long (max 500 characters).");
      return result(await guard(env, "ask", { id: b.id, askId: b.askId, question }));
    }

    case "deleteAsk":
      return result(await guard(env, "deleteAsk", { id: b.id, askId: str(b.askId, 64) }));

    case "delete":
      return result(await guard(env, "delete", { id: b.id }));

    case "clear":
      return result(await guard(env, "clear"));

    default:
      return bad("Unknown operation.");
  }
}
