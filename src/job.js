// POST /api/job { jobId, ack? }  – status/result of a queued page.
//   status: "queued" | "running" | "done" | "error"
//   ack: true deletes the result from the server once the app has saved it.
import { json } from "./auth.js";
import { guard } from "./guard.js";
import { requireAuth, guardError, usage } from "./fill.js";

export async function onRequestPost({ request, env }) {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const { jobId, ack } = (await request.json().catch(() => null)) ?? {};
  if (typeof jobId !== "string" || !jobId) return json({ error: "Missing job id." }, 400);
  const device = request.headers.get("x-device-id") || "";

  const g = await guard(env, "job", device, { jobId });
  if (!g.ok) return guardError(g);
  if (ack) {
    await guard(env, "ack", device, { jobId });
    return json({ ok: true });
  }
  return json({ jobId, status: g.status, result: g.result, error: g.error, errorStatus: g.errorStatus, ...usage(g) });
}
