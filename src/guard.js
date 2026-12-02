// Usage limits kept on the server in one Durable Object ("Guard"):
//   - daily page cap (resets 00:00 UTC, same time as the free AI allowance)
//   - one device at a time (the first device to unlock owns the app)
//
// Settings (Cloudflare → Settings → Variables and Secrets):
//   DAILY_PAGE_LIMIT  default 20; 0 = no cap
//   SINGLE_DEVICE     default on; "0" turns the one-device rule off
//   RESET_PASSWORD    optional secret; typing it on the lock screen frees the
//                     device lock so a new device can unlock

const today = () => new Date().toISOString().slice(0, 10);

export class Guard {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const body = await request.json().catch(() => ({}));
    const result = await this.handle(body);
    return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
  }

  async usage(limit) {
    const day = await this.storage.get("day");
    const used = day === today() ? (await this.storage.get("used")) || 0 : 0;
    return { used, limit, remaining: limit > 0 ? Math.max(0, limit - used) : null };
  }

  async deviceOk(device, single) {
    if (!single) return true;
    const owner = await this.storage.get("device");
    return !owner || owner === device;
  }

  async handle({ op, device, limit = 0, single = true }) {
    switch (op) {
      case "unlock": {
        if (!device) return { ok: false, reason: "no-device" };
        if (!(await this.deviceOk(device, single))) return { ok: false, reason: "other-device" };
        if (single) await this.storage.put("device", device);
        return { ok: true, ...(await this.usage(limit)) };
      }
      case "release": {
        await this.storage.delete("device");
        return { ok: true };
      }
      case "reserve": {
        if (!(await this.deviceOk(device, single))) return { ok: false, reason: "other-device" };
        const u = await this.usage(limit);
        if (limit > 0 && u.used >= limit) return { ok: false, reason: "limit", ...u };
        await this.storage.put({ day: today(), used: u.used + 1 });
        return { ok: true, ...(await this.usage(limit)) };
      }
      case "refund": {
        const u = await this.usage(limit);
        if (u.used > 0) await this.storage.put({ day: today(), used: u.used - 1 });
        return { ok: true, ...(await this.usage(limit)) };
      }
      default:
        return { ok: false, reason: "bad-op" };
    }
  }
}

export function limitsFrom(env) {
  const n = parseInt(env.DAILY_PAGE_LIMIT ?? "20", 10);
  return {
    limit: Number.isFinite(n) && n >= 0 ? n : 20,
    single: env.SINGLE_DEVICE !== "0",
  };
}

// Calls the Guard. If the GUARD binding is missing (e.g. some local setups),
// limits are skipped rather than breaking the app.
export async function guard(env, op, device) {
  if (!env.GUARD) return { ok: true, used: 0, limit: 0, remaining: null, disabled: true };
  const stub = env.GUARD.get(env.GUARD.idFromName("global"));
  const res = await stub.fetch("https://guard/", {
    method: "POST",
    body: JSON.stringify({ op, device, ...limitsFrom(env) }),
  });
  return res.json();
}
