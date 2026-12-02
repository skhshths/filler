// Page Filler – browser app
// 1. Upload each page to the server (/api/pages), which stores it for every
//    device and fills it in the background, even with the app closed.
// 2. Sync every few seconds and draw the answers over the page.
// 3. Let the user edit, move, resize, add and delete answers, then export PNG.

const SEND_MAX_SIDE = 1568;   // size the AI sees (also the editing/export size)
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

// ---------- Preferences (per browser, optional) ----------
const prefs = {
  get(k, d) { try { return localStorage.getItem("pf." + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("pf." + k, v); } catch { /* ignore */ } },
};

// ---------- Lock screen ----------
// The password is checked by the server (Cloudflare secret), never here.
// It is kept only in memory, so reloading the page locks the app again.
let appPassword = "";
let limits = { idleMinutes: 5, maxPagesPerUpload: 5 };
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
      headers: { "content-type": "application/json" },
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
  lockMsg.classList.remove("info");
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
  // The kill password was used somewhere since this device last opened:
  // clear what this browser kept (settings, instructions) and anything shown.
  let stored = null;
  try { stored = localStorage.getItem("pf.epoch"); } catch { /* ignore */ }
  if ((stored && Number(stored) !== info.epoch) || (knownEpoch != null && knownEpoch !== info.epoch)) {
    try { localStorage.clear(); } catch { /* ignore */ }
    els.instructions.value = "";
    for (const page of [...pages]) dropPage(page);
    syncVersion = 0;
  }
  knownEpoch = info.epoch;
  try { localStorage.setItem("pf.epoch", String(info.epoch)); } catch { /* ignore */ }
  try { indexedDB.deleteDatabase("pagefiller"); } catch { /* ignore */ } // old per-browser storage
  sync();
}

// Lock without losing anything: pages are hidden until the password is
// entered again (they're stored on the server either way).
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
  for (const page of pages) { clearTimeout(page.saveTimer); if (page.url?.startsWith("blob:")) URL.revokeObjectURL(page.url); page.img = null; page.base = null; page.answers = []; }
  queue.length = 0;
  pages.length = 0;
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

// ---------- Server API ----------
const api = (body) =>
  fetch("/api/pages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-password": appPassword },
    body: JSON.stringify(body),
  }).then(async (res) => ({ res, data: await res.json().catch(() => ({ error: `Server error (${res.status}).` })) }));

// ---------- Pages are stored on the server and shared by every device ----------
// This browser keeps only a temporary copy while the app is open. Every few
// seconds it asks the server what changed, so pages, edits and answers show up
// on every device. The kill password (typed anywhere) wipes the server and
// every device.
const SYNC_MS = 3000;
let syncVersion = 0;     // last server version this device has seen
let knownEpoch = null;   // wipe counter; if it changes, every device wipes itself
let syncing = false;

async function sync() {
  if (syncing || !appPassword) return;
  syncing = true;
  try {
    let r;
    try { r = await api({ op: "sync", since: syncVersion }); } catch { return; } // offline: try again later
    const { res, data } = r;
    if (!res.ok) return;
    if (knownEpoch != null && data.epoch !== knownEpoch) return selfDestruct(); // wiped from another device
    updateUsage(data);
    for (const id of data.deleted || []) {
      const page = pages.find((p) => p.id === id);
      if (page) dropPage(page);
    }
    for (const rec of (data.pages || []).sort((a, b) => a.created - b.created)) {
      const page = pages.find((p) => p.id === rec.id);
      if (page) mergePage(page, rec);
      else if (!pendingAdds.has(rec.id)) createPage(rec);
    }
    syncVersion = data.version;
  } finally {
    syncing = false;
  }
}
setInterval(sync, SYNC_MS);

// Server changes to a page this device already shows.
function mergePage(page, rec) {
  if (rec.version <= page.version) return;
  const editingHere = page.saveTimer || Date.now() - (page.lastEdit || 0) < 4000;
  Object.assign(page, {
    status: rec.status, error: rec.error, context: rec.context,
    description: rec.description, notesText: rec.notes, asks: rec.asks, version: rec.version, link: rec.link,
  });
  // Don't overwrite answers while you're in the middle of editing them here.
  if (!editingHere) {
    page.answers = rec.answers;
    page.savedJSON = JSON.stringify(rec.answers);
    if (page.selected >= page.answers.length) page.selected = -1;
  }
  renderAsks(page);
  applyStatus(page);
}

// Edits save to the server half a second after you stop typing or dragging.
function scheduleSave(page) {
  const now = JSON.stringify(page.answers);
  if (now === page.savedJSON) return;
  page.lastEdit = Date.now();
  clearTimeout(page.saveTimer);
  page.saveTimer = setTimeout(() => saveAnswers(page), 500);
}
async function saveAnswers(page) {
  page.saveTimer = null;
  const json = JSON.stringify(page.answers);
  if (json === page.savedJSON || page.deleted || !appPassword) return;
  try {
    const { res, data } = await api({ op: "update", id: page.id, answers: page.answers });
    if (res.ok) { page.savedJSON = json; page.version = Math.max(page.version || 0, data.version || 0); }
    else if (res.status === 404) dropPage(page);
    else scheduleSave(page); // try again
  } catch {
    page.saveTimer = setTimeout(() => saveAnswers(page), 3000); // offline: retry
  }
}

// ---------- Filling ----------
//   status: sending (uploading) → waiting → running (on the server) → done | error
const pendingAdds = new Set();

els.fillBtn.onclick = async () => {
  const items = queue.splice(0, queue.length);
  const linked = items.length > 1 && els.linked.checked;
  renderQueue();
  const batch = crypto.randomUUID();
  const created = Date.now();
  // Show every page straight away, then upload them in order.
  const uploads = items.map((item, i) => {
    const id = crypto.randomUUID();
    pendingAdds.add(id);
    const page = createPage({
      id, name: item.file.name || `Page ${i + 1}`, created: created + i,
      link: linked ? { batch, index: i } : null, status: "sending",
    }, item.url);
    return { item, page };
  });
  for (const { item, page } of uploads) await upload(page, item);
};

// Closing during the first moments would lose pages that haven't reached the
// server yet, so the browser asks "Leave site?" until uploads finish.
window.addEventListener("beforeunload", (e) => {
  if (pages.some((p) => p.status === "sending")) { e.preventDefault(); e.returnValue = ""; }
});

async function upload(page, item) {
  try {
    page.img ??= await loadImage(page.url);
    const c = scaledCanvas(page.img, SEND_MAX_SIDE);
    let image = canvasToBase64Jpeg(c, 0.88);
    if (image.length > 1_500_000) image = canvasToBase64Jpeg(c, 0.7);
    if (image.length > 1_800_000) image = canvasToBase64Jpeg(scaledCanvas(page.img, 1200), 0.7);
    page.base = c;
    const { res, data } = await api({
      op: "add", id: page.id, name: page.name, created: page.created, link: page.link,
      instructions: els.instructions.value, image,
    });
    updateUsage(data);
    if (!res.ok) throw Object.assign(new Error(data.error || `Server error (${res.status}).`), { status: res.status });
    mergePage(page, data.page);
  } catch (err) {
    page.status = "error";
    page.error = err.status ? err.message : "Couldn't upload this page. Check your connection and add it again.";
    page.unsaved = true; // never reached the server
    applyStatus(page);
  } finally {
    pendingAdds.delete(page.id);
    if (item) URL.revokeObjectURL(item.url);
  }
}

function createPage(rec, localUrl = null) {
  const node = els.tpl.content.firstElementChild.cloneNode(true);
  const page = {
    id: rec.id,
    name: rec.name,
    url: localUrl,               // object URL while uploading from this device
    created: rec.created,
    link: rec.link || null,      // { batch, index } when pages share context
    status: rec.status || "waiting",
    error: rec.error || "",
    answers: rec.answers || [],
    savedJSON: JSON.stringify(rec.answers || []),
    context: rec.context || "",
    description: rec.description || "",
    notesText: rec.notes || "",
    asks: rec.asks || [],        // your own questions: { id, question, status, answer, error }
    version: rec.version || 0,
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
  // Keep pages in upload order.
  const after = pages.filter((p) => p.created > page.created).sort((a, b) => a.created - b.created)[0];
  els.pages.insertBefore(node, after ? after.node : null);
  pages.push(page);
  els.empty.hidden = true;
  updatePageButtons();
  showPage(page);
  return page;
}

async function showPage(page) {
  try {
    if (!page.img) {
      if (!page.url) {
        const { res, data } = await api({ op: "image", id: page.id });
        if (!res.ok) throw new Error(data.error || "Couldn't load this page's image.");
        page.url = `data:image/jpeg;base64,${data.image}`;
      }
      page.img = await loadImage(page.url);
    }
  } catch (err) {
    showOverlay(page, "error", err.message);
    return;
  }
  if (page.deleted) return;
  if (!page.base) page.base = scaledCanvas(page.img, SEND_MAX_SIDE);
  page.canvas.width = page.base.width;
  page.canvas.height = page.base.height;
  applyStatus(page);
}

// Updates the page card to match its status.
async function applyStatus(page) {
  const retry = $(".retry", page.node);
  const download = $(".download", page.node);
  const busy = ["sending", "waiting", "running"].includes(page.status);
  retry.disabled = busy || page.unsaved;
  download.disabled = busy || !page.base;
  $(".ask button", page.node).disabled = page.status === "sending" || page.unsaved;
  $(".page-desc", page.node).textContent = page.description || "";
  page.notes.hidden = !page.notesText;
  page.notes.textContent = page.notesText;
  renderList(page);
  await fontsReady();
  redraw(page);
  if (page.status === "error") showOverlay(page, "error", page.error);
  else if (busy) showOverlay(page, "loading", statusText(page));
  else hideOverlay(page);
  updatePageButtons();
}

function statusText(page) {
  if (page.status === "sending") return "Uploading…";
  if (page.status === "waiting" && page.link && page.link.index > 0) return "Waiting for the earlier pages…";
  if (page.status === "waiting") return "In the queue… it keeps going even if you close the app";
  return "Reading and answering… it keeps going even if you close the app";
}

async function rerun(page) {
  const { res, data } = await api({ op: "rerun", id: page.id, instructions: els.instructions.value }).catch(() => ({ res: {}, data: {} }));
  updateUsage(data);
  if (res.ok) return mergePage(page, data.page);
  if (res.status === 404) return dropPage(page);
  showOverlay(page, "error", data.error || "Couldn't reach the server. Try again.");
}

// Removes the page from the screen (it was deleted here or on another device).
function dropPage(page) {
  page.deleted = true;
  clearTimeout(page.saveTimer);
  if (page.url?.startsWith("blob:")) URL.revokeObjectURL(page.url);
  page.node.remove();
  const i = pages.indexOf(page);
  if (i >= 0) pages.splice(i, 1);
  els.empty.hidden = pages.length > 0;
  updatePageButtons();
}

async function removePage(page, ask = true) {
  if (ask && ["waiting", "running"].includes(page.status) && !confirm("This page is still being filled. Remove it anyway?")) return;
  if (ask && !confirm("Remove this page from every device?")) return;
  if (!page.unsaved) {
    const { res } = await api({ op: "delete", id: page.id }).catch(() => ({ res: {} }));
    if (!res.ok && res.status !== 404) return alert("Couldn't reach the server. Try again.");
  }
  dropPage(page);
}

function updatePageButtons() {
  els.clearAll.hidden = pages.length < 2;
  els.downloadAll.hidden = pages.filter((p) => p.status === "done").length < 2;
}

els.clearAll.onclick = async () => {
  if (!confirm(`Remove all ${pages.length} pages from every device?`)) return;
  const { res } = await api({ op: "clear" }).catch(() => ({ res: {} }));
  if (!res.ok) return alert("Couldn't reach the server. Try again.");
  for (const page of [...pages]) dropPage(page);
};

// ---------- "Ask about this page" ----------
async function askQuestion(page, question) {
  const askId = crypto.randomUUID();
  page.asks = [...page.asks, { id: askId, question, status: "sending", answer: "", error: "" }];
  renderAsks(page);
  const { res, data } = await api({ op: "ask", id: page.id, askId, question }).catch(() => ({ res: {}, data: {} }));
  updateUsage(data);
  if (res.ok) return mergePage(page, data.page);
  const ask = page.asks.find((a) => a.id === askId);
  if (ask) { ask.status = "error"; ask.error = data.error || "Couldn't reach the server. Try again."; ask.local = true; }
  renderAsks(page);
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
      add.textContent = page.answers.some((x) => x.askId === ask.id) ? "Add to page again" : "Add to page";
      add.onclick = () => addAskToPage(page, ask);
      actions.append(add);
    } else if (ask.status === "error") {
      a.textContent = ask.error;
      a.classList.add("error");
      const retry = document.createElement("button");
      retry.className = "button secondary small";
      retry.textContent = "Ask again";
      retry.onclick = async () => { await removeAsk(page, ask); askQuestion(page, ask.question); };
      actions.append(retry);
    } else {
      a.innerHTML = `<span class="mini-spinner"></span> Thinking… (keeps going if you close the app)`;
    }
    $(".del", li).onclick = () => removeAsk(page, ask);
    list.append(li);
  }
}

async function removeAsk(page, ask) {
  page.asks = page.asks.filter((a) => a.id !== ask.id);
  renderAsks(page);
  if (!ask.local) await api({ op: "deleteAsk", id: page.id, askId: ask.id }).catch(() => {});
}

// Writes the question and answer onto the bottom of the page; drag to move.
function addAskToPage(page, ask) {
  const stacked = page.answers.filter((a) => a.askId).length;
  const h = 0.1;
  page.answers.push({
    question: `Your question: ${ask.question}`,
    answer: `Q: ${ask.question}\nA: ${ask.answer}`,
    kind: "text",
    askId: ask.id,
    x: 0.05,
    y: Math.max(0.02, 1 - h - 0.02 - stacked * (h + 0.01)),
    w: 0.9,
    h,
  });
  renderAsks(page);
  renderList(page);
  select(page, page.answers.length - 1);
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
  if (!forExport && save && page.status === "done" && !page.unsaved) scheduleSave(page);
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
