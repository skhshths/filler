// POST /api/fill  – adds a page to the background queue and returns at once.
// Body (JSON): { jobId, image: <base64 JPEG>, instructions?, previousPages? }
//          or  { jobId, kind: "ask", image, question, pageAnswers? }  (your own question)
// Headers: x-app-password, x-device-id
// The page is filled by the Durable Object (src/guard.js) even if the app is
// closed; the app collects the result with POST /api/job.
import { checkPassword, json, penalty } from "./auth.js";
import { guard } from "./guard.js";

// Durable Object storage holds at most 2 MB per value; the browser keeps
// images well under this.
const MAX_IMAGE_CHARS = 1_800_000;

export const usage = (g) => ({ used: g.used, limit: g.limit, remaining: g.remaining });

export async function requireAuth(request, env) {
  const auth = await checkPassword(env, request.headers.get("x-app-password"));
  if (auth === "ok") return null;
  if (auth !== "unconfigured") await penalty();
  return json({ error: "Locked. Reload the page and enter the password." }, 401);
}

export function guardError(g) {
  if (g.reason === "other-device") return json({ error: "This app is being used on another device." }, 423);
  if (g.reason === "limit") return json({ error: `Daily limit reached (${g.limit} pages). It resets at 00:00 UTC.`, ...usage(g) }, 429);
  if (g.reason === "missing") return json({ error: "This page's result has expired or was deleted. Press Re-run." }, 404);
  if (g.reason === "no-guard") return json({ error: "Server is missing the GUARD Durable Object (see wrangler.toml)." }, 500);
  return json({ error: "Server error while queueing the page." }, 500);
}

export async function onRequestPost({ request, env }) {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const body = await request.json().catch(() => null);
  const { jobId, image, instructions, previousPages, kind, question, pageAnswers } = body ?? {};
  if (typeof jobId !== "string" || !/^[\w-]{8,64}$/.test(jobId)) return json({ error: "Missing job id." }, 400);
  if (typeof image !== "string" || !image) return json({ error: "Missing image." }, 400);
  if (image.length > MAX_IMAGE_CHARS) return json({ error: "Image is too large. Try a smaller photo." }, 413);

  const device = request.headers.get("x-device-id") || "";
  let payload;
  if (kind === "ask") {
    // "Ask about this page": the user's own question.
    if (typeof question !== "string" || !question.trim()) return json({ error: "Type a question first." }, 400);
    if (question.length > 500) return json({ error: "Question is too long (max 500 characters)." }, 400);
    payload = { kind: "ask", image, question, pageAnswers: Array.isArray(pageAnswers) ? pageAnswers.slice(0, 60) : [] };
  } else {
    payload = {
      kind: "fill",
      image,
      instructions: typeof instructions === "string" ? instructions.slice(0, 2000) : "",
      previousPages: Array.isArray(previousPages) ? previousPages.slice(-10) : [],
    };
  }
  const g = await guard(env, "enqueue", device, { jobId, payload });
  if (!g.ok) return guardError(g);
  return json({ jobId, status: g.status, ...usage(g) }, 202);
}
