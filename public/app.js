// Page Filler – browser app
// 1. Save each page in the browser (IndexedDB) and queue it on the server
//    (/api/fill). The server keeps working even if the app is closed.
// 2. Collect results (/api/job) and draw the answers over the page.
// 3. Let the user edit, move, resize, add and delete answers, then export PNG.

const SEND_MAX_SIDE = 1568;   // size the AI sees
const EDIT_MAX_SIDE = 2400;   // size of the editing/export canvas
const HANDLE = 14;            // resize handle size in canvas pixels at 1000px width

const $ = (sel, root = document) => root.querySelector(sel);
const els = {
  drop: $("#drop"),
  fileInput: $("#fileInput"),
  cameraInput: $("#cameraInput"),
  queue: $("#queue"),
  instructions: $("#instructions"),
  font: $("#fontSelect"),
  ink: $("#inkColor"),
  showBoxes: $("#showBoxes"),
  linked: $("#linkedPages"),
  fillBtn: $("#fillBtn"),
  downloadAll: $("#downloadAll"),
  clearAll: $("#clearAll"),
  pages: $("#pages"),
  empty: $("#emptyState"),
  tpl: $("#pageTpl"),
  modeBadge: $("#modeBadge"),
};

const queue = [];   // { id, file, url }
const pages = [];   // page state objects
let nextId = 1;
const MAX_CONTEXT_CHARS = 6000; // earlier-page context sent with each page

// ---------- Preferences (per browser, optional) ----------
const prefs = {
  get(k, d) { try { return localStorage.getItem("pf." + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("pf." + k, v); } catch { /* ignore */ } },
};

// ---------- Device ID (for the one-device rule) ----------
// A random ID for this browser. The kill password deletes it along with
// everything else, and the server frees the device lock at the same time.
const deviceId = (() => {
  try {
    let id = localStorage.getItem("pf.device");
    if (!id) { id = crypto.randomUUID(); localStorage.setItem("pf.device", id); }
    return id;
  } catch { return crypto.randomUUID(); }
})();

// ---------- Lock screen ----------
// The password is checked by the server (Cloudflare secret), never here.
// It is kept only in memory, so reloading the page locks the app again.
let appPassword = "";
let limits = { idleMinutes: 5, maxPagesPerUpload: 5 };
let unlockWaiters = [];
const lockForm = $("#lockForm");
const pwInput = $("#pw");
const lockMsg = $("#lockMsg");

lockForm.onsubmit = async (e) => {
  e.preventDefault();
  const password = pwInput.value;
  const btn = lockForm.querySelector("button");
  btn.disabled = true;
  lockMsg.textContent = "";
  let res, data;
  try {
    res = await fetch("/api/unlock", {
      method: "POST",
      headers: { "content-type": "application/json", "x-device-id": deviceId },
      body: JSON.stringify({ password }),
    });
    data = await res.json().catch(() => ({}));
  } catch {
    data = { error: "Can't reach the server. Check your connection." };
  }
  btn.disabled = false;
  pwInput.value = "";

  if (res?.status === 500 && data.reset) return selfDestruct();
  if (res?.ok && data.ok) return unlock(password, data);

  lockMsg.textContent = data.error || "Wrong password.";
  lockMsg.classList.toggle("info", Boolean(data.released));
  lockForm.classList.remove("shake");
  void lockForm.offsetWidth;
  lockForm.classList.add("shake");
  pwInput.focus();
};

let prefsLoaded = false;
function unlock(password, info) {
  appPassword = password;
  limits = { idleMinutes: info.idleMinutes ?? 5, maxPagesPerUpload: info.maxPagesPerUpload ?? 5 };
  $("#lock").hidden = true;
  $("#app").hidden = false;
  lockMsg.textContent = "";
  if (!prefsLoaded) {
    prefsLoaded = true;
    els.font.value = prefs.get("font", els.font.value);
    els.ink.value = prefs.get("ink", els.ink.value);
    els.instructions.value = prefs.get("instructions", "");
  }
  els.modeBadge.hidden = true;
  if (info.mock) { els.modeBadge.hidden = false; els.modeBadge.textContent = "Mock mode: sample answers"; }
  else if (!info.aiConfigured) { els.modeBadge.hidden = false; els.modeBadge.textContent = "AI not connected"; }
  updateUsage(info);
  renderQueue();
  touch();
  unlockWaiters.forEach((resolve) => resolve());
  unlockWaiters = [];
  restorePages().then(() => { poll(); pump(); });
}

// Lock without losing work: pages stay in memory but are hidden until the
// password is entered again. (Reloading the page clears everything.)
function softLock(reason = "") {
  if (!appPassword) return;
  appPassword = "";
  $("#app").hidden = true;
  $("#lock").hidden = false;
  lockMsg.classList.add("info");
  lockMsg.textContent = reason;
  pwInput.value = "";
  pwInput.focus();
}

// Wait until unlocked (used by page fills that were running when it locked).
const waitUnlocked = () => (appPassword ? Promise.resolve() : new Promise((r) => unlockWaiters.push(r)));

$("#lockBtn").onclick = () => softLock("Locked.");

// ---------- Auto-lock when idle or away ----------
const AWAY_LOCK_SECONDS = 60;
let lastActive = Date.now();
let hiddenAt = 0;
function touch() { lastActive = Date.now(); }
["pointerdown", "keydown", "wheel", "touchstart", "input"].forEach((t) => window.addEventListener(t, touch, { passive: true }));
setInterval(() => {
  if (appPassword && limits.idleMinutes > 0 && Date.now() - lastActive > limits.idleMinutes * 60_000) {
    softLock("Locked after inactivity.");
  }
}, 10_000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > AWAY_LOCK_SECONDS * 1000) softLock("Locked while you were away.");
  hiddenAt = 0;
  touch();
});

// ---------- Daily usage ----------
function updateUsage(u) {
  const el = $("#usage");
  if (!u || u.limit == null) return;
  if (!u.limit) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `${u.remaining} of ${u.limit} pages left today`;
  el.classList.toggle("low", u.remaining <= Math.max(1, Math.floor(u.limit / 5)));
}

// Kill password: delete everything this app holds in the browser, then show
// what looks like an ordinary server error page.
async function selfDestruct() {
  appPassword = "";
  for (const item of queue) URL.revokeObjectURL(item.url);
  for (const page of pages) { URL.revokeObjectURL(page.url); page.img = null; page.base = null; page.answers = []; }
  queue.length = 0;
  pages.length = 0;
  await closeDb();
  try { indexedDB.deleteDatabase(DB_NAME); } catch { /* ignore */ }
  try { localStorage.clear(); } catch { /* ignore */ }
  try { sessionStorage.clear(); } catch { /* ignore */ }
  try { for (const k of await caches.keys()) await caches.delete(k); } catch { /* ignore */ }
  try {
    for (const db of (await indexedDB.databases?.()) || []) if (db.name) indexedDB.deleteDatabase(db.name);
  } catch { /* ignore */ }
  try { for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister(); } catch { /* ignore */ }

  document.title = "500 Internal Server Error";
  document.head.querySelectorAll('link[rel="stylesheet"], style').forEach((n) => n.remove());
  document.body.removeAttribute("class");
  document.body.style.cssText = "margin:0;background:#fff;color:#000;font-family:Times New Roman,serif";
  document.body.innerHTML =
    '<div style="padding:8px 16px"><h1 style="font-size:2em;margin:.67em 0">Internal Server Error</h1>' +
    "<p>The server encountered an internal error or misconfiguration and was unable to complete your request.</p>" +
    "<p>Please try again later.</p><hr></div>";
  history.replaceState(null, "", location.pathname);
}

// ---------- Upload queue ----------
function addFiles(fileList) {
  const max = limits.maxPagesPerUpload;
  let skipped = 0;
  for (const file of fileList) {
    if (!file.type.startsWith("image/")) continue;
    if (max > 0 && queue.length >= max) { skipped++; continue; }
    queue.push({ id: nextId++, file, url: URL.createObjectURL(file) });
  }
  renderQueue();
  const msg = $("#queueMsg");
  msg.hidden = !skipped;
  msg.textContent = skipped ? `Max ${max} pages per upload. ${skipped} page${skipped > 1 ? "s were" : " was"} not added.` : "";
}

function renderQueue() {
  els.queue.innerHTML = "";
  for (const item of queue) {
    const div = document.createElement("div");
    div.className = "thumb";
    div.innerHTML = `<img alt=""><span class="num">${queue.indexOf(item) + 1}</span><button title="Remove" aria-label="Remove">×</button>`;
    div.querySelector("img").src = item.url;
    div.querySelector("button").onclick = (e) => {
      e.preventDefault();
      queue.splice(queue.indexOf(item), 1);
      URL.revokeObjectURL(item.url);
      renderQueue();
    };
    els.queue.append(div);
  }
  els.fillBtn.disabled = queue.length === 0;
  els.linked.closest("label").hidden = queue.length < 2;
  els.fillBtn.textContent = queue.length > 1 ? `Fill ${queue.length} pages` : "Fill page";
}

els.fileInput.onchange = () => { addFiles(els.fileInput.files); els.fileInput.value = ""; };
els.cameraInput.onchange = () => { addFiles(els.cameraInput.files); els.cameraInput.value = ""; };
els.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") els.fileInput.click(); });
["dragenter", "dragover"].forEach((t) => els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => els.drop.addEventListener(t, () => els.drop.classList.remove("over")));
els.drop.addEventListener("drop", (e) => { e.preventDefault(); addFiles(e.dataTransfer.files); });
window.addEventListener("paste", (e) => {
  if (!appPassword) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) addFiles(files);
});

els.instructions.oninput = () => prefs.set("instructions", els.instructions.value);
els.font.onchange = () => { prefs.set("font", els.font.value); redrawAll(); };
els.ink.oninput = () => { prefs.set("ink", els.ink.value); redrawAll(); };
els.showBoxes.onchange = redrawAll;

// ---------- Image helpers ----------
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not read this image. Try a JPG or PNG."));
    img.src = url;
  });
}

function scaledCanvas(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

function canvasToBase64Jpeg(c, quality = 0.9) {
  return c.toDataURL("image/jpeg", quality).split(",")[1];
}

// ---------- Saved pages (IndexedDB, in this browser) ----------
// Every page is saved the moment it's added, and again after every change,
// so closing the app never loses work. The kill password deletes all of it.
const DB_NAME = "pagefiller";
let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("pages", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function dbDo(mode, fn) {
  try {
    const d = await db();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction("pages", mode);
      const out = fn(tx.objectStore("pages"));
      tx.oncomplete = () => resolve(out?.result);
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("Saving pages is unavailable in this browser:", err);
    return undefined;
  }
}
const dbAll = () => dbDo("readonly", (s) => s.getAll());
const dbDelete = (id) => dbDo("readwrite", (s) => s.delete(id));
async function closeDb() {
  if (!dbPromise) return;
  try { (await dbPromise).close(); } catch { /* ignore */ }
  dbPromise = null;
}

function pageRecord(p) {
  return {
    id: p.id, name: p.name, blob: p.blob, link: p.link, created: p.created,
    status: p.status, jobId: p.jobId, error: p.error,
    answers: p.answers, context: p.context, description: p.description, notes: p.notesText,
    asks: p.asks,
  };
}
async function savePage(page) {
  if (page.deleted) return;
  clearTimeout(page.saveTimer);
  await dbDo("readwrite", (s) => s.put(pageRecord(page)));
}
// Edits (typing, dragging) save half a second after you stop.
function scheduleSave(page) {
  clearTimeout(page.saveTimer);
  page.saveTimer = setTimeout(() => savePage(page), 500);
}

// ---------- Filling ----------
// Pages go into a queue on the server, which keeps working even if this app
// is closed. The app checks back every few seconds and collects results.
//   status: waiting (not sent yet) → queued/running (on the server) → done | error
const POLL_MS = 3000;

els.fillBtn.onclick = async () => {
  const items = queue.splice(0, queue.length);
  const linked = items.length > 1 && els.linked.checked;
  renderQueue();
  const batch = crypto.randomUUID();
  const created = Date.now();
  for (const [i, item] of items.entries()) {
    const page = createPage({
      id: crypto.randomUUID(),
      name: item.file.name || `Page ${i + 1}`,
      blob: item.file,
      link: linked ? { batch, index: i } : null,
      created: created + i,
      status: "waiting",
    });
    URL.revokeObjectURL(item.url);
    await savePage(page);
  }
  pump();
};

function createPage(rec) {
  const node = els.tpl.content.firstElementChild.cloneNode(true);
  const page = {
    id: rec.id,
    name: rec.name,
    blob: rec.blob,
    url: URL.createObjectURL(rec.blob),
    created: rec.created,
    link: rec.link || null,      // { batch, index } when pages share context
    status: rec.status || "waiting",
    jobId: rec.jobId || null,
    error: rec.error || "",
    answers: rec.answers || [],
    context: rec.context || "",  // the AI's summary of this page, passed to later pages
    description: rec.description || "",
    notesText: rec.notes || "",
    // your own questions: { id, question, status, jobId, answer, error }
    // One interrupted mid-send may or may not have reached the server; check it.
    asks: (rec.asks || []).map((a) => (a.status === "sending" ? { ...a, status: "queued" } : a)),
    node,
    canvas: $("canvas", node),
    overlay: $(".overlay", node),
    list: $(".answer-list", node),
    notes: $(".notes", node),
    img: null,
    base: null,
    selected: -1,
  };
  $(".page-title", node).textContent = page.link ? `Page ${page.link.index + 1} · ${page.name}` : page.name;
  $(".retry", node).onclick = () => rerun(page);
  $(".download", node).onclick = () => downloadPage(page);
  $(".remove", node).onclick = () => removePage(page);
  $(".add", node).onclick = () => addAnswer(page, { x: 0.1, y: 0.1, w: 0.3, h: 0.04 });
  attachCanvasEvents(page);
  $(".ask", node).onsubmit = (e) => {
    e.preventDefault();
    const input = $(".ask-input", node);
    const q = input.value.trim();
    if (!q) return input.focus();
    input.value = "";
    askQuestion(page, q);
  };
  $(".ask-input", node).onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $(".ask", node).requestSubmit(); }
  };
  renderAsks(page);
  els.pages.append(node);
  pages.push(page);
  els.empty.hidden = true;
  updatePageButtons();
  showPage(page);
  return page;
}

async function showPage(page) {
  try {
    page.img ??= await loadImage(page.url);
  } catch (err) {
    showOverlay(page, "error", err.message);
    return;
  }
  if (!page.base) {
    const edit = scaledCanvas(page.img, EDIT_MAX_SIDE);
    page.canvas.width = edit.width;
    page.canvas.height = edit.height;
    page.base = edit;
  }
  applyStatus(page);
}

// Updates the page card to match its status.
async function applyStatus(page) {
  const retry = $(".retry", page.node);
  const download = $(".download", page.node);
  const busy = ["waiting", "queued", "running"].includes(page.status);
  retry.disabled = busy;
  download.disabled = busy || !page.base;
  $(".page-desc", page.node).textContent = page.description || "";
  page.notes.hidden = !page.notesText;
  page.notes.textContent = page.notesText;
  renderList(page);
  await fontsReady();
  redraw(page, { save: false });
  if (page.status === "error") showOverlay(page, "error", page.error);
  else if (busy) showOverlay(page, "loading", statusText(page));
  else hideOverlay(page);
  els.downloadAll.hidden = pages.filter((p) => p.status === "done").length < 2;
}

function statusText(page) {
  if (page.status === "waiting" && page.link && page.link.index > 0) return "Waiting for the earlier pages…";
  if (page.status === "waiting") return "Sending…";
  if (page.status === "queued") return "In the queue… it keeps going even if you close the app";
  return "Reading and answering… it keeps going even if you close the app";
}

// Summaries and current answers of earlier pages in the same linked batch.
// Uses the answers as they are now, so your edits carry forward.
function previousPagesFor(page) {
  if (!page.link) return [];
  const earlier = pages
    .filter((p) => p.link && p.link.batch === page.link.batch && p.link.index < page.link.index && (p.context || p.answers.length))
    .sort((a, b) => a.link.index - b.link.index)
    .map((p) => ({
      page: p.link.index + 1,
      context: p.context,
      answers: p.answers.filter((a) => a.answer.trim()).map((a) => ({ question: a.question, answer: a.answer })),
    }));
  // Keep the most recent pages if it gets long.
  while (earlier.length > 1 && JSON.stringify(earlier).length > MAX_CONTEXT_CHARS) earlier.shift();
  return earlier;
}

// A linked page waits until every earlier page in its batch has finished.
function readyToSend(page) {
  if (!page.link) return true;
  return pages
    .filter((p) => p.link && p.link.batch === page.link.batch && p.link.index < page.link.index)
    .every((p) => p.status === "done" || p.status === "error");
}

const api = (path, body) =>
  fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-password": appPassword, "x-device-id": deviceId },
    body: JSON.stringify(body),
  }).then(async (res) => ({ res, data: await res.json().catch(() => ({ error: `Server error (${res.status}).` })) }));

let pumping = false;
// Sends every page that is ready. Safe to call any time.
async function pump() {
  if (pumping || !appPassword) return;
  pumping = true;
  try {
    for (const page of [...pages].sort((a, b) => a.created - b.created)) {
      if (page.deleted || page.status !== "waiting" || !readyToSend(page)) continue;
      await submit(page);
    }
  } finally {
    pumping = false;
  }
}

async function submit(page) {
  try {
    page.img ??= await loadImage(page.url);
    const send = scaledCanvas(page.img, SEND_MAX_SIDE);
    let image = canvasToBase64Jpeg(send, 0.9);
    if (image.length > 1_500_000) image = canvasToBase64Jpeg(send, 0.7);
    // Reuse the id if a send was interrupted: the server ignores duplicates,
    // so a page is never queued (or counted) twice.
    page.jobId ??= crypto.randomUUID();
    await savePage(page);
    const { res, data } = await api("/api/fill", {
      jobId: page.jobId,
      image,
      instructions: els.instructions.value,
      previousPages: previousPagesFor(page),
    });
    updateUsage(data);
    if (!res.ok) throw Object.assign(new Error(data.error || `Server error (${res.status}).`), { status: res.status });
    page.status = data.status || "queued";
  } catch (err) {
    if (err.status === 401) return; // locked meanwhile; stays "waiting" and resumes after unlock
    page.status = "error";
    page.error = err.status ? err.message : "Couldn't reach the server. Check your connection, then press Re-run.";
  }
  await savePage(page);
  applyStatus(page);
}

// Checks the server for pages that are still being filled.
let polling = false;
// ---------- "Ask about this page" ----------
async function askQuestion(page, question) {
  const ask = { id: crypto.randomUUID(), question, status: "sending", jobId: crypto.randomUUID(), answer: "", error: "" };
  page.asks.push(ask);
  renderAsks(page);
  await savePage(page);
  try {
    page.img ??= await loadImage(page.url);
    const send = scaledCanvas(page.img, SEND_MAX_SIDE);
    let image = canvasToBase64Jpeg(send, 0.9);
    if (image.length > 1_500_000) image = canvasToBase64Jpeg(send, 0.7);
    const { res, data } = await api("/api/fill", {
      jobId: ask.jobId,
      kind: "ask",
      question,
      image,
      pageAnswers: page.answers.filter((a) => a.answer.trim()).map((a) => ({ question: a.question, answer: a.answer })),
    });
    updateUsage(data);
    if (!res.ok) throw new Error(data.error || `Server error (${res.status}).`);
    ask.status = "queued";
  } catch (err) {
    ask.status = "error";
    ask.error = err.message === "Failed to fetch" ? "Couldn't reach the server. Try again." : err.message;
  }
  renderAsks(page);
  await savePage(page);
}

function renderAsks(page) {
  const list = $(".ask-list", page.node);
  list.innerHTML = "";
  for (const ask of page.asks) {
    const li = document.createElement("li");
    li.className = "ask-item";
    li.innerHTML = `
      <div class="ask-q"><strong>Q:</strong> <span></span><button class="del" title="Delete" aria-label="Delete question">×</button></div>
      <div class="ask-a"></div>
      <div class="ask-actions"></div>`;
    $(".ask-q span", li).textContent = ask.question;
    const a = $(".ask-a", li);
    const actions = $(".ask-actions", li);
    if (ask.status === "done") {
      a.textContent = ask.answer;
      const add = document.createElement("button");
      add.className = "button secondary small";
      add.textContent = ask.added ? "Add to page again" : "Add to page";
      add.onclick = () => addAskToPage(page, ask);
      actions.append(add);
    } else if (ask.status === "error") {
      a.textContent = ask.error;
      a.classList.add("error");
      const retry = document.createElement("button");
      retry.className = "button secondary small";
      retry.textContent = "Ask again";
      retry.onclick = () => { removeAsk(page, ask); askQuestion(page, ask.question); };
      actions.append(retry);
    } else {
      a.innerHTML = `<span class="mini-spinner"></span> Thinking… (keeps going if you close the app)`;
    }
    $(".del", li).onclick = () => removeAsk(page, ask);
    list.append(li);
  }
}

function removeAsk(page, ask) {
  page.asks.splice(page.asks.indexOf(ask), 1);
  if (["queued", "running"].includes(ask.status)) api("/api/job", { jobId: ask.jobId, ack: true }).catch(() => {});
  renderAsks(page);
  savePage(page);
}

// Writes the question and answer onto the bottom of the page; drag to move.
async function addAskToPage(page, ask) {
  const stacked = page.answers.filter((a) => a.fromAsk).length;
  const h = 0.1;
  page.answers.push({
    question: `Your question: ${ask.question}`,
    answer: `Q: ${ask.question}\nA: ${ask.answer}`,
    kind: "text",
    fromAsk: true,
    x: 0.05,
    y: Math.max(0.02, 1 - h - 0.02 - stacked * (h + 0.01)),
    w: 0.9,
    h,
  });
  ask.added = true;
  if (page.status !== "done") { page.status = "done"; page.error = ""; }
  renderAsks(page);
  await applyStatus(page);
  select(page, page.answers.length - 1);
  await savePage(page);
}

async function pollAsks() {
  for (const page of pages.filter((p) => !p.deleted)) {
    for (const ask of page.asks.filter((a) => ["queued", "running"].includes(a.status))) {
      let r;
      try { r = await api("/api/job", { jobId: ask.jobId }); } catch { return; }
      const { res, data } = r;
      if (res.status === 401) return;
      updateUsage(data);
      if (res.status === 404) { ask.status = "error"; ask.error = "This question wasn't sent before the app closed, or has expired. Ask again."; }
      else if (!res.ok) { ask.status = "error"; ask.error = data.error || `Server error (${res.status}).`; }
      else if (data.status === "done") { ask.status = "done"; ask.answer = data.result.answer; }
      else if (data.status === "error") { ask.status = "error"; ask.error = data.error || "The AI couldn't answer. Ask again."; }
      else continue;
      await savePage(page);
      renderAsks(page);
      api("/api/job", { jobId: ask.jobId, ack: true }).catch(() => {});
    }
  }
}

async function poll() {
  if (polling || !appPassword) return;
  polling = true;
  try {
    for (const page of pages.filter((p) => !p.deleted && ["queued", "running"].includes(p.status) && p.jobId)) {
      let r;
      try { r = await api("/api/job", { jobId: page.jobId }); } catch { break; } // offline: try again later
      const { res, data } = r;
      if (res.status === 401) break;
      updateUsage(data);
      if (!res.ok) {
        page.status = "error";
        page.error = data.error || `Server error (${res.status}).`;
      } else if (data.status === "done") {
        Object.assign(page, {
          status: "done",
          error: "",
          answers: data.result.answers,
          context: data.result.page_context || "",
          description: data.result.page_description || "",
          notesText: data.result.notes
            ? `Note: ${data.result.notes}`
            : data.result.answers.length ? "" : "No questions were found on this page. You can still add answers by hand.",
          selected: -1,
        });
      } else if (data.status === "error") {
        page.status = "error";
        page.error = data.error || "Filling this page failed. Press Re-run.";
      } else {
        if (data.status !== page.status) { page.status = data.status; applyStatus(page); savePage(page); }
        continue;
      }
      await savePage(page); // saved here first…
      applyStatus(page);
      api("/api/job", { jobId: page.jobId, ack: true }).catch(() => {}); // …then removed from the server
    }
    await pollAsks();
  } finally {
    polling = false;
  }
  pump();
}
setInterval(poll, POLL_MS);

async function rerun(page) {
  page.status = "waiting";
  page.jobId = null;
  page.error = "";
  await savePage(page);
  applyStatus(page);
  pump();
}

async function removePage(page) {
  if (["queued", "running"].includes(page.status) && !confirm("This page is still being filled. Remove it anyway?")) return;
  page.deleted = true;
  clearTimeout(page.saveTimer);
  await dbDelete(page.id);
  if (page.jobId) api("/api/job", { jobId: page.jobId, ack: true }).catch(() => {});
  URL.revokeObjectURL(page.url);
  page.node.remove();
  pages.splice(pages.indexOf(page), 1);
  els.empty.hidden = pages.length > 0;
  updatePageButtons();
  pump(); // a linked page may have been waiting on this one
}

function updatePageButtons() {
  els.clearAll.hidden = pages.length < 2;
  els.downloadAll.hidden = pages.filter((p) => p.status === "done").length < 2;
}

els.clearAll.onclick = async () => {
  if (!confirm(`Remove all ${pages.length} pages from this device?`)) return;
  for (const page of [...pages]) { page.status = "done"; await removePage(page); }
};

// Brings back saved pages after unlocking (once per visit).
let restored = false;
async function restorePages() {
  if (restored) return;
  restored = true;
  const recs = ((await dbAll()) || []).sort((a, b) => a.created - b.created);
  for (const rec of recs) {
    if (!rec.blob) { dbDelete(rec.id); continue; }
    createPage(rec);
  }
  if (recs.length) { poll(); pump(); }
}

function showOverlay(page, kind, msg) {
  page.overlay.hidden = false;
  page.overlay.classList.toggle("error", kind === "error");
  page.overlay.innerHTML = kind === "loading"
    ? `<div class="spinner"></div><span></span>`
    : `<span></span><button class="button secondary small">Dismiss</button>`;
  if (kind === "loading") page.overlay.querySelector("span").textContent = msg || "Reading and answering…";
  if (kind === "error") {
    page.overlay.querySelector("span").textContent = msg;
    page.overlay.querySelector("button").onclick = () => hideOverlay(page);
  }
}
function hideOverlay(page) { page.overlay.hidden = true; }

// ---------- Answer list (side panel) ----------
function renderList(page) {
  page.list.innerHTML = "";
  page.answers.forEach((a, i) => {
    const li = document.createElement("li");
    li.className = "answer" + (i === page.selected ? " selected" : "");
    li.innerHTML = `
      <div class="answer-head">
        <span class="q"></span>
        <span class="conf"></span>
        <select title="How to mark">
          <option value="text">Write</option>
          <option value="check">Check ✓</option>
          <option value="circle">Circle ◯</option>
        </select>
        <button class="del" title="Delete answer" aria-label="Delete answer">🗑</button>
      </div>
      <textarea rows="2"></textarea>`;
    $(".q", li).textContent = a.question || `Answer ${i + 1}`;
    $(".q", li).title = a.question || "";
    const conf = $(".conf", li);
    if (a.confidence) { conf.textContent = a.confidence; conf.classList.add(a.confidence); } else conf.remove();
    const sel = $("select", li);
    sel.value = a.kind;
    sel.onchange = () => { a.kind = sel.value; redraw(page); };
    const ta = $("textarea", li);
    ta.value = a.answer;
    ta.oninput = () => { a.answer = ta.value; redraw(page); };
    ta.onfocus = () => select(page, i, false);
    $(".del", li).onclick = () => {
      page.answers.splice(i, 1);
      page.selected = -1;
      renderList(page);
      redraw(page);
    };
    li.onclick = (e) => { if (e.target === li) select(page, i, false); };
    page.list.append(li);
  });
}

function select(page, i, scroll = true) {
  page.selected = i;
  [...page.list.children].forEach((li, j) => li.classList.toggle("selected", j === i));
  if (scroll && i >= 0) page.list.children[i]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  redraw(page);
}

function addAnswer(page, box) {
  page.answers.push({ question: "Added by you", answer: "", kind: "text", ...box });
  renderList(page);
  select(page, page.answers.length - 1);
  page.list.lastElementChild?.querySelector("textarea")?.focus();
}

// ---------- Drawing ----------
async function fontsReady() {
  const f = els.font.value;
  try { await document.fonts.load(`40px "${f}"`); } catch { /* fall back silently */ }
}

function redrawAll() { fontsReady().then(() => pages.forEach(redraw)); }

function redraw(page, { forExport = false, save = true } = {}) {
  const c = page.canvas;
  if (!page.base) return;
  if (!forExport && save && page.status === "done") scheduleSave(page);
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.drawImage(page.base, 0, 0);
  const W = c.width, H = c.height;
  const unit = W / 1000;

  page.answers.forEach((a, i) => {
    const x = a.x * W, y = a.y * H, w = a.w * W, h = a.h * H;
    ctx.save();
    ctx.strokeStyle = els.ink.value;
    ctx.fillStyle = els.ink.value;
    if (a.kind === "check") drawCheck(ctx, x, y, w, h);
    else if (a.kind === "circle") drawCircle(ctx, x, y, w, h, unit);
    else drawText(ctx, a.answer, x, y, w, h, unit);
    ctx.restore();

    if (!forExport && els.showBoxes.checked) {
      ctx.save();
      const sel = i === page.selected;
      ctx.strokeStyle = sel ? "rgba(43,89,217,.95)" : "rgba(43,89,217,.35)";
      ctx.lineWidth = (sel ? 2 : 1) * unit;
      ctx.setLineDash(sel ? [] : [4 * unit, 3 * unit]);
      ctx.strokeRect(x, y, w, h);
      if (sel) {
        const s = HANDLE * unit;
        ctx.fillStyle = "rgba(43,89,217,.95)";
        ctx.fillRect(x + w - s / 2, y + h - s / 2, s, s);
      }
      ctx.restore();
    }
  });
}

function wrapLines(ctx, text, maxWidth) {
  const out = [];
  for (const para of String(text).split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) { out.push(""); continue; }
    let line = "";
    for (const word of words) {
      const test = line ? line + " " + word : word;
      if (ctx.measureText(test).width <= maxWidth || !line) {
        // Break a single word that is wider than the box.
        if (!line && ctx.measureText(word).width > maxWidth) {
          let chunk = "";
          for (const ch of word) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) { out.push(chunk); chunk = ch; }
            else chunk += ch;
          }
          line = chunk;
        } else line = test;
      } else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out;
}

function drawText(ctx, text, x, y, w, h, unit) {
  if (!text.trim()) return;
  const family = els.font.value;
  const handwriting = family === "Caveat" || family === "Patrick Hand";
  const lineGap = 1.15;
  const pad = Math.min(w, h) * 0.06;
  const maxW = Math.max(1, w - pad * 2);
  const maxH = Math.max(1, h - pad * 2);
  const minSize = 9 * unit;
  // Start from the box height (single line) and shrink until everything fits.
  let size = Math.min(maxH / lineGap, 46 * unit) * (handwriting ? 1.1 : 0.9);
  let lines;
  for (;;) {
    ctx.font = `${size}px "${family}", sans-serif`;
    lines = wrapLines(ctx, text, maxW);
    if (lines.length * size * lineGap <= maxH || size <= minSize) break;
    size *= 0.92;
  }
  ctx.textBaseline = "alphabetic";
  const lineH = size * lineGap;
  // Single-line answers sit on the bottom of the box (on the blank line);
  // multi-line answers start at the top.
  const top = lines.length === 1 ? y + h - pad - lineH : y + pad;
  lines.forEach((line, i) => {
    ctx.fillText(line, x + pad, top + (i + 1) * lineH - size * 0.25);
  });
}

function drawCheck(ctx, x, y, w, h) {
  const s = Math.min(w, h);
  const cx = x + w / 2, cy = y + h / 2;
  ctx.lineWidth = Math.max(2, s * 0.14);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(cx - s * 0.42, cy + s * 0.02);
  ctx.lineTo(cx - s * 0.1, cy + s * 0.36);
  ctx.lineTo(cx + s * 0.5, cy - s * 0.48);
  ctx.stroke();
}

function drawCircle(ctx, x, y, w, h, unit) {
  ctx.lineWidth = Math.max(2, 2.4 * unit);
  ctx.beginPath();
  ctx.ellipse(x + w / 2, y + h / 2, w / 2 + 6 * unit, h / 2 + 5 * unit, -0.03, 0, Math.PI * 2);
  ctx.stroke();
}

// ---------- Canvas interaction (move / resize / add) ----------
function attachCanvasEvents(page) {
  const c = page.canvas;
  let drag = null;

  const toCanvas = (e) => {
    const r = c.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (c.width / r.width), y: (e.clientY - r.top) * (c.height / r.height) };
  };

  const hit = (p) => {
    const W = c.width, H = c.height, s = HANDLE * (W / 1000);
    // Resize handle of the selected box first.
    const sa = page.answers[page.selected];
    if (sa) {
      const hx = (sa.x + sa.w) * W, hy = (sa.y + sa.h) * H;
      if (Math.abs(p.x - hx) <= s && Math.abs(p.y - hy) <= s) return { i: page.selected, mode: "resize" };
    }
    for (let i = page.answers.length - 1; i >= 0; i--) {
      const a = page.answers[i];
      if (p.x >= a.x * W && p.x <= (a.x + a.w) * W && p.y >= a.y * H && p.y <= (a.y + a.h) * H) return { i, mode: "move" };
    }
    return null;
  };

  c.addEventListener("pointerdown", (e) => {
    if (!page.base) return;
    const p = toCanvas(e);
    const h = hit(p);
    if (!h) { select(page, -1); return; }
    select(page, h.i);
    const a = page.answers[h.i];
    drag = { ...h, start: p, orig: { ...a } };
    c.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  c.addEventListener("pointermove", (e) => {
    const p = toCanvas(e);
    if (!drag) {
      const h = page.base && hit(p);
      c.classList.toggle("grab", h?.mode === "move");
      c.classList.toggle("resize", h?.mode === "resize");
      return;
    }
    const a = page.answers[drag.i];
    const dx = (p.x - drag.start.x) / c.width, dy = (p.y - drag.start.y) / c.height;
    if (drag.mode === "move") {
      a.x = Math.min(1 - a.w, Math.max(0, drag.orig.x + dx));
      a.y = Math.min(1 - a.h, Math.max(0, drag.orig.y + dy));
    } else {
      a.w = Math.min(1 - a.x, Math.max(0.01, drag.orig.w + dx));
      a.h = Math.min(1 - a.y, Math.max(0.01, drag.orig.h + dy));
    }
    redraw(page);
  });

  const end = () => { drag = null; };
  c.addEventListener("pointerup", end);
  c.addEventListener("pointercancel", end);

  c.addEventListener("dblclick", (e) => {
    if (!page.base) return;
    const p = toCanvas(e);
    if (hit(p)) return;
    const w = 0.3, h = 0.04;
    addAnswer(page, {
      x: Math.min(1 - w, p.x / c.width),
      y: Math.min(1 - h, Math.max(0, p.y / c.height - h / 2)),
      w, h,
    });
  });

  c.addEventListener("keydown", (e) => {
    if ((e.key === "Delete" || e.key === "Backspace") && page.selected >= 0) {
      page.answers.splice(page.selected, 1);
      page.selected = -1;
      renderList(page);
      redraw(page);
    }
  });
  c.tabIndex = 0;
}

// ---------- Export ----------
function exportBlob(page) {
  return new Promise((resolve) => {
    redraw(page, { forExport: true });
    page.canvas.toBlob((blob) => { redraw(page); resolve(blob); }, "image/png");
  });
}

function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function outName(page) {
  return page.name.replace(/\.[^.]+$/, "") + "-filled.png";
}

async function downloadPage(page) {
  await fontsReady();
  saveBlob(await exportBlob(page), outName(page));
}

els.downloadAll.onclick = async () => {
  await fontsReady();
  for (const page of pages.filter((p) => p.base && p.status === "done")) {
    saveBlob(await exportBlob(page), outName(page));
    await new Promise((r) => setTimeout(r, 300));
  }
};
