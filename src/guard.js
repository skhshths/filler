// All server-side state lives in one Durable Object ("Guard"):
//   - every page (image, answers, edits, your questions), shared by all devices
//   - the background queue: pages and questions are filled here, so nothing
//     depends on any device staying open
//   - the daily page cap (resets 00:00 UTC, same time as the free AI allowance)
//   - the wipe counter ("epoch"): the kill password deletes everything and
//     bumps it, and every device that notices the change wipes itself
//
// Storage keys:
//   page:<id>  page record (no image)          img:<id>  page image (base64 JPEG)
//   del:<id>   tombstone so other devices learn a page was deleted
//   meta:version  increases on every change (devices sync "what changed since N")
//   meta:epoch    wipe counter
//   day / used    daily cap counter
//
// Setting: DAILY_PAGE_LIMIT (default 20; 0 = no cap)

import { runAI } from "./ai.js";

const today = () => new Date().toISOString().slice(0, 10);
const STUCK_MS = 10 * 60 * 1000;          // a "running" item older than this is retried
const PARALLEL = 2;                        // AI calls at the same time
const ALARM_BUDGET_MS = 10 * 60 * 1000;   // stop and reschedule before the alarm time limit
const TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;

// Fields a device receives when syncing.
const publicPage = (p) => ({
  id: p.id, name: p.name, created: p.created, link: p.link,
  status: p.status, error: p.error || "",
  answers: p.answers || [], context: p.context || "", description: p.description || "", notes: p.notes || "",
  asks: (p.asks || []).map(({ id, question, status, answer, error }) => ({ id, question, status, answer: answer || "", error: error || "" })),
  version: p.version,
});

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

  // ---------- helpers ----------
  async usage(limit) {
    const day = await this.storage.get("day");
    const used = day === today() ? (await this.storage.get("used")) || 0 : 0;
    return { used, limit, remaining: limit > 0 ? Math.max(0, limit - used) : null };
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
  async nextVersion() {
    const v = ((await this.storage.get("meta:version")) || 0) + 1;
    await this.storage.put("meta:version", v);
    return v;
  }
  async epoch() { return (await this.storage.get("meta:epoch")) || 1; }
  async savePage(page) {
    page.version = await this.nextVersion();
    await this.storage.put(`page:${page.id}`, page);
    return page;
  }
  getPage(id) { return this.storage.get(`page:${id}`); }
  async allPages() { return [...(await this.storage.list({ prefix: "page:" })).values()]; }
  async deletePage(id) {
    await this.storage.delete([`page:${id}`, `img:${id}`]);
    await this.storage.put(`del:${id}`, { version: await this.nextVersion(), at: Date.now() });
  }
  async wake() {
    if ((await this.storage.getAlarm()) == null) await this.storage.setAlarm(Date.now());
  }
  async status(limit) {
    return { ...(await this.usage(limit)), epoch: await this.epoch() };
  }

  // ---------- requests from the Worker ----------
  async handle(b) {
    const limit = b.limit || 0;
    switch (b.op) {
      case "usage":
        return { ok: true, ...(await this.status(limit)) };

      case "sync": {
        // Everything that changed since version `since` (0 = everything).
        const version = (await this.storage.get("meta:version")) || 0;
        const base = { ok: true, version, ...(await this.status(limit)) };
        if (b.since >= version) return { ...base, pages: [], deleted: [] };
        const pages = (await this.allPages()).filter((p) => p.version > b.since).map(publicPage);
        const dels = await this.storage.list({ prefix: "del:" });
        const deleted = [...dels].filter(([, d]) => d.version > b.since).map(([k]) => k.slice(4));
        return { ...base, pages, deleted };
      }

      case "image": {
        const image = await this.storage.get(`img:${b.id}`);
        return image ? { ok: true, image } : { ok: false, reason: "missing" };
      }

      case "add": {
        const p = b.page;
        if (await this.getPage(p.id)) return { ok: true, page: publicPage(await this.getPage(p.id)), ...(await this.status(limit)) }; // retried upload
        const slot = await this.reserve(limit);
        const page = {
          ...p,
          status: slot.ok ? "waiting" : "error",
          error: slot.ok ? "" : `Daily limit reached (${slot.limit} pages). Press Re-run after 00:00 UTC.`,
          answers: [], asks: [], context: "", description: "", notes: "",
        };
        await this.storage.put(`img:${p.id}`, b.image);
        await this.savePage(page);
        if (slot.ok) await this.wake();
        return { ok: true, page: publicPage(page), ...(await this.status(limit)) };
      }

      case "update": {
        const page = await this.getPage(b.id);
        if (!page) return { ok: false, reason: "missing" };
        page.answers = b.answers;
        await this.savePage(page);
        return { ok: true, version: page.version };
      }

      case "rerun": {
        const page = await this.getPage(b.id);
        if (!page) return { ok: false, reason: "missing" };
        if (["waiting", "running"].includes(page.status)) return { ok: true, page: publicPage(page), ...(await this.status(limit)) };
        const slot = await this.reserve(limit);
        if (!slot.ok) return slot;
        Object.assign(page, { status: "waiting", error: "", instructions: b.instructions ?? page.instructions });
        await this.savePage(page);
        await this.wake();
        return { ok: true, page: publicPage(page), ...slot, epoch: await this.epoch() };
      }

      case "ask": {
        const page = await this.getPage(b.id);
        if (!page) return { ok: false, reason: "missing" };
        if ((page.asks || []).some((a) => a.id === b.askId)) return { ok: true, page: publicPage(page), ...(await this.status(limit)) };
        const slot = await this.reserve(limit);
        if (!slot.ok) return slot;
        page.asks = [...(page.asks || []), { id: b.askId, question: b.question, status: "queued", created: Date.now() }];
        await this.savePage(page);
        await this.wake();
        return { ok: true, page: publicPage(page), ...slot, epoch: await this.epoch() };
      }

      case "deleteAsk": {
        const page = await this.getPage(b.id);
        if (!page) return { ok: false, reason: "missing" };
        page.asks = (page.asks || []).filter((a) => a.id !== b.askId);
        await this.savePage(page);
        return { ok: true };
      }

      case "delete":
        if (await this.getPage(b.id)) await this.deletePage(b.id);
        return { ok: true };

      case "clear":
        for (const p of await this.allPages()) await this.deletePage(p.id);
        return { ok: true };

      case "purge": {
        // Kill password: delete every page, image and record of them, and
        // bump the wipe counter so every device wipes itself.
        const keys = [];
        for (const prefix of ["page:", "img:", "del:", "job:"]) keys.push(...(await this.storage.list({ prefix })).keys());
        for (let i = 0; i < keys.length; i += 128) await this.storage.delete(keys.slice(i, i + 128));
        await this.storage.put("meta:epoch", (await this.epoch()) + 1);
        await this.nextVersion();
        return { ok: true, deleted: keys.length };
      }

      default:
        return { ok: false, reason: "bad-op" };
    }
  }

  // ---------- background worker: runs even with every device closed ----------
  async alarm() {
    const started = Date.now();
    for (;;) {
      const pages = await this.allPages();
      const now = Date.now();
      const tasks = [];

      for (const page of pages) {
        // Retry anything stuck mid-run (e.g. the server restarted).
        let changed = false;
        if (page.status === "running" && now - (page.startedAt || 0) > STUCK_MS) { page.status = "waiting"; changed = true; }
        for (const a of page.asks || []) {
          if (a.status === "running" && now - (a.startedAt || 0) > STUCK_MS) { a.status = "queued"; changed = true; }
        }
        if (changed) await this.savePage(page);

        if (page.status === "waiting" && this.ready(page, pages)) tasks.push(() => this.fillPage(page.id));
        for (const a of page.asks || []) if (a.status === "queued") tasks.push(() => this.answerAsk(page.id, a.id));
      }

      // Old tombstones are no longer needed.
      for (const [k, d] of await this.storage.list({ prefix: "del:" })) if (now - d.at > TOMBSTONE_MS) await this.storage.delete(k);

      if (!tasks.length) return;
      await Promise.all(tasks.slice(0, PARALLEL).map((t) => t()));
      if (Date.now() - started > ALARM_BUDGET_MS) { await this.storage.setAlarm(Date.now()); return; }
    }
  }

  // A linked page waits until every earlier page in its batch has finished.
  ready(page, pages) {
    if (!page.link) return true;
    return pages
      .filter((p) => p.link && p.link.batch === page.link.batch && p.link.index < page.link.index)
      .every((p) => p.status === "done" || p.status === "error");
  }

  previousPages(page, pages) {
    if (!page.link) return [];
    return pages
      .filter((p) => p.link && p.link.batch === page.link.batch && p.link.index < page.link.index && p.status === "done")
      .sort((a, b) => a.link.index - b.link.index)
      .map((p) => ({
        page: p.link.index + 1,
        context: p.context,
        answers: (p.answers || []).filter((a) => String(a.answer).trim()).map((a) => ({ question: a.question, answer: a.answer })),
      }));
  }

  async fillPage(id) {
    const page = await this.getPage(id);
    if (!page || page.status !== "waiting") return;
    page.status = "running";
    page.startedAt = Date.now();
    await this.savePage(page);
    const limit = this.limit();
    try {
      const image = await this.storage.get(`img:${id}`);
      const result = await runAI(this.env, {
        kind: "fill",
        image,
        instructions: page.instructions,
        previousPages: this.previousPages(page, await this.allPages()),
      });
      const fresh = await this.getPage(id);
      if (!fresh) return; // deleted or wiped meanwhile: don't bring it back
      Object.assign(fresh, {
        status: "done",
        error: "",
        answers: result.answers,
        context: result.page_context || "",
        description: result.page_description || "",
        notes: result.notes ? `Note: ${result.notes}` : result.answers.length ? "" : "No questions were found on this page. You can still add answers by hand.",
      });
      await this.savePage(fresh);
    } catch (err) {
      const fresh = await this.getPage(id);
      if (!fresh) return;
      await this.refund(limit); // failed pages don't count toward the daily cap
      Object.assign(fresh, { status: "error", error: err?.publicMessage || "Something went wrong while filling this page. Press Re-run." });
      await this.savePage(fresh);
    }
  }

  async answerAsk(pageId, askId) {
    let page = await this.getPage(pageId);
    let ask = page?.asks?.find((a) => a.id === askId);
    if (!ask || ask.status !== "queued") return;
    ask.status = "running";
    ask.startedAt = Date.now();
    await this.savePage(page);
    const limit = this.limit();
    let update;
    try {
      const image = await this.storage.get(`img:${pageId}`);
      const pageAnswers = (page.answers || []).filter((a) => String(a.answer).trim()).map((a) => ({ question: a.question, answer: a.answer }));
      const result = await runAI(this.env, { kind: "ask", image, question: ask.question, pageAnswers });
      update = { status: "done", answer: result.answer, error: "" };
    } catch (err) {
      await this.refund(limit);
      update = { status: "error", error: err?.publicMessage || "The AI couldn't answer. Ask again." };
    }
    page = await this.getPage(pageId);
    ask = page?.asks?.find((a) => a.id === askId);
    if (!ask) return; // deleted meanwhile
    Object.assign(ask, update);
    await this.savePage(page);
  }

  limit() { return limitsFrom(this.env).limit; }
}

export function limitsFrom(env) {
  const n = parseInt(env?.DAILY_PAGE_LIMIT ?? "20", 10);
  return { limit: Number.isFinite(n) && n >= 0 ? n : 20 };
}

// Calls the Guard from the Worker.
export async function guard(env, op, extra = {}) {
  if (!env.GUARD) return { ok: false, reason: "no-guard" };
  const stub = env.GUARD.get(env.GUARD.idFromName("global"));
  const res = await stub.fetch("https://guard/", {
    method: "POST",
    body: JSON.stringify({ op, ...limitsFrom(env), ...extra }),
  });
  return res.json();
}
