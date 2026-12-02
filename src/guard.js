// Server-side state, kept in one Durable Object ("Guard"):
//   - daily page cap (resets 00:00 UTC, same time as the free AI allowance)
//   - one device at a time (the first device to unlock owns the app)
//   - the job queue: pages are filled here, in the background, so closing
//     the app doesn't stop or lose them. Results wait until the app collects
//     them (and are deleted after 24 hours or by the kill password).
//
// Settings (Cloudflare → Settings → Variables and Secrets):
//   DAILY_PAGE_LIMIT  default 20; 0 = no cap
//   SINGLE_DEVICE     default on; "0" turns the one-device rule off
//   RESET_PASSWORD    optional secret; frees the device lock

import { runAI } from "./ai.js";

const today = () => new Date().toISOString().slice(0, 10);
const JOB_TTL_MS = 24 * 60 * 60 * 1000;   // unclaimed results are deleted after this
const STUCK_MS = 10 * 60 * 1000;          // a "running" job older than this is retried
const PARALLEL = 2;                        // pages filled at the same time
const ALARM_BUDGET_MS = 10 * 60 * 1000;   // stop and reschedule before the alarm time limit

export class Guard {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const body = await request.json().catch(() => ({}));
    const result = await this.handle(body);
    return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
  }

  // ---------- usage + device ----------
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

  async reserve(limit) {
    const u = await this.usage(limit);
    if (limit > 0 && u.used >= limit) return { ok: false, reason: "limit", ...u };
    await this.storage.put({ day: today(), used: u.used + 1 });
    return { ok: true, ...(await this.usage(limit)) };
  }

  async refund(limit) {
    const u = await this.usage(limit);
    if (u.used > 0) await this.storage.put({ day: today(), used: u.used - 1 });
  }

  // ---------- requests from the Worker ----------
  async handle({ op, device, limit = 0, single = true, jobId, payload }) {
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
        return this.reserve(limit);
      }
      case "refund": {
        await this.refund(limit);
        return { ok: true, ...(await this.usage(limit)) };
      }
      case "enqueue": {
        if (!(await this.deviceOk(device, single))) return { ok: false, reason: "other-device" };
        if (!jobId) return { ok: false, reason: "bad-job" };
        const existing = await this.storage.get(`job:${jobId}`);
        if (existing) return { ok: true, status: existing.status, ...(await this.usage(limit)) }; // retried request
        const slot = await this.reserve(limit);
        if (!slot.ok) return slot;
        await this.storage.put(`job:${jobId}`, { id: jobId, device, status: "queued", payload, created: Date.now(), limit });
        await this.wake();
        return { ok: true, status: "queued", ...slot };
      }
      case "job": {
        const job = await this.storage.get(`job:${jobId}`);
        if (!job) return { ok: false, reason: "missing" };
        if (single && job.device !== device) return { ok: false, reason: "other-device" };
        return {
          ok: true,
          status: job.status,
          result: job.result,
          error: job.error,
          errorStatus: job.errorStatus,
          ...(await this.usage(limit)),
        };
      }
      case "ack": {
        await this.storage.delete(`job:${jobId}`);
        return { ok: true };
      }
      case "purge": {
        // Kill password: delete every queued page and result.
        const jobs = await this.storage.list({ prefix: "job:" });
        await this.storage.delete([...jobs.keys()]);
        return { ok: true, deleted: jobs.size };
      }
      default:
        return { ok: false, reason: "bad-op" };
    }
  }

  async wake() {
    const at = await this.storage.getAlarm();
    if (at == null) await this.storage.setAlarm(Date.now());
  }

  // ---------- background worker: runs even with no browser connected ----------
  async alarm() {
    const started = Date.now();
    for (;;) {
      const jobs = [...(await this.storage.list({ prefix: "job:" })).values()];
      const now = Date.now();

      // Housekeeping: drop old results, retry jobs that got stuck mid-run.
      for (const job of jobs) {
        if (now - job.created > JOB_TTL_MS) await this.storage.delete(`job:${job.id}`);
        else if (job.status === "running" && now - (job.startedAt || 0) > STUCK_MS) {
          job.status = "queued";
          await this.storage.put(`job:${job.id}`, job);
        }
      }

      const next = jobs
        .filter((j) => j.status === "queued" && now - j.created <= JOB_TTL_MS)
        .sort((a, b) => a.created - b.created)
        .slice(0, PARALLEL);
      if (!next.length) return;
      await Promise.all(next.map((job) => this.process(job)));

      if (Date.now() - started > ALARM_BUDGET_MS) {
        await this.storage.setAlarm(Date.now()); // continue in a fresh alarm
        return;
      }
    }
  }

  async process(job) {
    job.status = "running";
    job.startedAt = Date.now();
    await this.storage.put(`job:${job.id}`, job);
    try {
      const result = await runAI(this.env, job.payload);
      // The job may have been deleted meanwhile (kill password) – don't bring it back.
      if (!(await this.storage.get(`job:${job.id}`))) return;
      await this.storage.put(`job:${job.id}`, { ...job, status: "done", result, payload: null, finishedAt: Date.now() });
    } catch (err) {
      if (!(await this.storage.get(`job:${job.id}`))) return;
      await this.refund(job.limit || 0); // failed pages don't count toward the daily cap
      await this.storage.put(`job:${job.id}`, {
        ...job,
        status: "error",
        error: err?.publicMessage || "Something went wrong while filling this page.",
        errorStatus: err?.status || 502,
        payload: null,
        finishedAt: Date.now(),
      });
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

// Calls the Guard. Without the GUARD binding the background queue can't run.
export async function guard(env, op, device, extra = {}) {
  if (!env.GUARD) {
    if (["enqueue", "job"].includes(op)) return { ok: false, reason: "no-guard" };
    return { ok: true, used: 0, limit: 0, remaining: null, disabled: true };
  }
  const stub = env.GUARD.get(env.GUARD.idFromName("global"));
  const res = await stub.fetch("https://guard/", {
    method: "POST",
    body: JSON.stringify({ op, device, ...limitsFrom(env), ...extra }),
  });
  return res.json();
}
