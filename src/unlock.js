// POST /api/unlock  { password }
//   right password  -> 200 { ok, mock, aiConfigured, used, limit, remaining, epoch, idleMinutes, maxPagesPerUpload }
//   kill password   -> deletes every page on the server and bumps the wipe counter
//                      (every device then wipes itself), then a 500 that looks like an
//                      ordinary server crash; this page wipes itself
//   wrong password  -> 401 after a delay
import { checkPassword, json, penalty } from "./auth.js";
import { guard } from "./guard.js";

const intEnv = (v, d) => {
  const n = parseInt(v ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

export async function onRequestPost({ request, env }) {
  const body = await request.json().catch(() => ({}));
  const result = await checkPassword(env, body?.password);

  if (result === "unconfigured") {
    return json({ error: "This site isn't set up yet: the owner needs to add APP_PASSWORD in Cloudflare." }, 503);
  }
  if (result === "kill") {
    // Same delay as a wrong guess, so it doesn't stand out.
    await Promise.all([guard(env, "purge").catch(() => {}), penalty()]);
    return json({ error: "Internal Server Error", reset: true }, 500);
  }
  if (result === "bad") {
    await penalty();
    return json({ error: "Wrong password." }, 401);
  }

  const g = await guard(env, "usage");
  return json({
    ok: true,
    mock: env.MOCK === "1",
    aiConfigured: Boolean(env.AI || env.OLLAMA_URL),
    used: g.used,
    limit: g.limit,
    remaining: g.remaining,
    epoch: g.epoch,
    idleMinutes: intEnv(env.IDLE_LOCK_MINUTES, 5),
    maxPagesPerUpload: intEnv(env.MAX_PAGES_PER_UPLOAD, 5),
  });
}
