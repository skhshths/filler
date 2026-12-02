// POST /api/unlock  { password }   header: x-device-id
//   right password  -> 200 { ok, mock, aiConfigured, used, limit, remaining, idleMinutes, maxPagesPerUpload }
//                      or 423 if another device is using the app (SINGLE_DEVICE)
//   kill password   -> frees the device lock, then a 500 that looks like an ordinary
//                      server crash; the page wipes itself
//   reset password  -> frees the device lock (RESET_PASSWORD)
//   wrong password  -> 401 after a delay
import { checkPassword, json, penalty } from "./auth.js";
import { guard } from "./guard.js";

const intEnv = (v, d) => {
  const n = parseInt(v ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

export async function onRequestPost({ request, env }) {
  const body = await request.json().catch(() => ({}));
  const device = request.headers.get("x-device-id") || "";
  const result = await checkPassword(env, body?.password);

  if (result === "unconfigured") {
    return json({ error: "This site isn't set up yet: the owner needs to add APP_PASSWORD in Cloudflare." }, 503);
  }
  if (result === "kill") {
    // Free the device lock and delete every queued page and result on the server.
    await Promise.all([guard(env, "release").catch(() => {}), guard(env, "purge").catch(() => {}), penalty()]);
    return json({ error: "Internal Server Error", reset: true }, 500);
  }
  if (result === "release") {
    await guard(env, "release");
    return json({ released: true, error: "Device lock cleared. Now enter the password on the device you want to use." }, 409);
  }
  if (result === "bad") {
    await penalty();
    return json({ error: "Wrong password." }, 401);
  }

  const g = await guard(env, "unlock", device);
  if (!g.ok && g.reason === "other-device") {
    return json({ error: "This app is already being used on another device." }, 423);
  }
  if (!g.ok) return json({ error: "Couldn't identify this device. Allow site storage and try again." }, 400);

  return json({
    ok: true,
    mock: env.MOCK === "1",
    aiConfigured: Boolean(env.AI || env.OLLAMA_URL),
    used: g.used,
    limit: g.limit,
    remaining: g.remaining,
    idleMinutes: intEnv(env.IDLE_LOCK_MINUTES, 5),
    maxPagesPerUpload: intEnv(env.MAX_PAGES_PER_UPLOAD, 5),
  });
}
