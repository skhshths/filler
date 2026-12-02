// POST /api/unlock  { password }
//   right password -> 200 { ok, mock, keyConfigured }
//   kill password  -> 500 that looks like an ordinary server crash; the page wipes itself
//   wrong password -> 401 after a delay
import { checkPassword, json, penalty } from "../../lib/auth.js";

export async function onRequestPost({ request, env }) {
  const body = await request.json().catch(() => ({}));
  const result = await checkPassword(env, body?.password);

  if (result === "unconfigured") {
    return json({ error: "This site isn't set up yet: the owner needs to add APP_PASSWORD in Cloudflare." }, 503);
  }
  if (result === "kill") {
    await penalty(); // same delay as a wrong guess, so it doesn't stand out
    return json({ error: "Internal Server Error", reset: true }, 500);
  }
  if (result === "bad") {
    await penalty();
    return json({ error: "Wrong password." }, 401);
  }
  return json({ ok: true, mock: env.MOCK === "1", aiConfigured: Boolean(env.AI || env.OLLAMA_URL) });
}
