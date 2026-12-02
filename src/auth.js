// Password checks for Page Filler.
// Both passwords are Cloudflare secrets (never in this repo):
//   APP_PASSWORD   unlocks the app
//   KILL_PASSWORD  makes the app wipe itself and show a fake server error

const enc = new TextEncoder();

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(text))));
}

// Constant-time comparison so response timing doesn't leak how close a guess was.
async function same(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** @returns {Promise<"ok"|"kill"|"release"|"bad"|"unconfigured">} */
export async function checkPassword(env, given) {
  if (!env.APP_PASSWORD) return "unconfigured";
  const pw = typeof given === "string" ? given : "";
  // Always run every comparison so timing is the same for every outcome.
  const [isApp, isKill, isRelease] = await Promise.all([
    same(pw, env.APP_PASSWORD),
    env.KILL_PASSWORD ? same(pw, env.KILL_PASSWORD) : Promise.resolve(false),
    env.RESET_PASSWORD ? same(pw, env.RESET_PASSWORD) : Promise.resolve(false),
  ]);
  if (isKill) return "kill";
  if (isApp) return "ok";
  if (isRelease) return "release";
  return "bad";
}

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

// Slow down guessing. (Add a Cloudflare rate-limiting rule too; see README.)
export const penalty = () => new Promise((r) => setTimeout(r, 1200));
