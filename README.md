# Page Filler

Upload photos or scans of pages with questions (worksheets, homework, quizzes, forms). A free AI reads each page, answers every question, and writes the answers onto the page where they belong. You can fix anything in the editor, then download the filled pages as PNGs.

- **Free AI:** **Cloudflare Workers AI** (Meta Llama 4 Scout, a model that can read images). It needs no API key and no credit card. **Ollama** on your own computer is also supported.
- **Multi-page:** pages uploaded together can be linked, so page 3 can use the reading passage from page 1.
- **Pages on every device:** pages are saved online the moment you add them. Open the app on your phone, laptop or anywhere else and they're all there, with edits and answers syncing within a few seconds. Filling keeps going even with every device closed.
- **Ask about this page:** type your own question under any page. The AI answers from the page, and **Add to page** writes the Q&A onto the bottom of the page.
- **Locked down:** password lock, a **kill password** that wipes everything on every device and shows a fake error, a **daily page limit**, **auto-lock** when idle, and a **max pages per upload**.
- **Hosting:** one Cloudflare Worker (free plan) serving the website plus a small API.

---

## Contents

1. [How it works](#how-it-works)
2. [Deploy to Cloudflare](#deploy-to-cloudflare)
3. [Using the app](#using-the-app)
4. [Multi-page worksheets](#multi-page-worksheets)
5. [Pages on every device](#pages-on-every-device)
6. [Ask about this page](#ask-about-this-page)
7. [Security and limits](#security-and-limits)
8. [Free AI limits and accuracy](#free-ai-limits-and-accuracy)
9. [Optional: Ollama on your own computer](#optional-ollama-on-your-own-computer)
10. [Settings reference](#settings-reference)
11. [Run and test locally](#run-and-test-locally)
12. [Project structure](#project-structure)
13. [Troubleshooting](#troubleshooting)

---

## How it works

```
Any device (public/)                            Cloudflare Worker (src/)
────────────────────                            ────────────────────────
Lock screen ── password ──────────────────────▶ /api/unlock  checks secrets; pages left today; wipe counter
Add pages → shrink to ≤1568 px JPEG ──────────▶ /api/pages   "add": stores the page, reserves 1 page of
                                                             today's cap, queues it
Edits, re-runs, questions, removals ──────────▶ /api/pages   "update" / "rerun" / "ask" / "delete" …
                                                                   │
                                                Guard (Durable Object) ◀┘
                                                  • every page, image, answer and question
                                                  • background queue: runs the AI (Workers AI / Ollama)
                                                    with every device closed; linked pages in order
                                                  • daily cap (refunds failures) · wipe counter
Every 3 s: "what changed?" ◀──────────────────▶ /api/pages   "sync": only what changed since last time
Canvas editor: draw text / ✓ / ◯ · drag · resize · edit
Download PNG (made in the browser)
```

- For each question the AI returns the answer, a box for where to write it, and how to mark it: **write**, **check** a box, or **circle** an option.
- **Pages are stored on the server** (in the Durable Object, inside your Cloudflare account) and shared by every device that unlocks the app. A browser only holds a temporary copy while it's open.
- Text shrinks and wraps to fit each box. One-line answers sit on the blank line.

---

## Deploy to Cloudflare

You need a free Cloudflare account. Everything here works on the free plan.

### 1. Connect the repo

If you already created the Worker from this repo (**Workers & Pages → Create → Import a repository**), skip to step 2. Otherwise:

1. **dash.cloudflare.com → Workers & Pages → Create → Import a repository** → pick `filler`.
2. **Deploy command:** `npx wrangler deploy` (the default). **Build command:** leave empty.
3. Production branch: `main`.

> **Worker name:** `wrangler.toml` says `name = "filler"`. If your Worker in the dashboard has a different name, change that line to match it, or the build will warn or fail.

`wrangler.toml` sets up three things automatically on deploy:
- **Static assets:** the website in `public/`
- **Workers AI** binding `AI`: the free AI
- **Durable Object** `Guard`: stores the pages, runs the background queue, keeps the daily cap. It's created on first deploy.

### 2. Add the passwords as encrypted secrets

The passwords are **not in the code**. Anyone can read a website's JavaScript, so they live only in Cloudflare.

Your Worker → **Settings → Variables and Secrets → Add**, choose **Type: Secret**:

| Name | Example | Purpose |
|---|---|---|
| `APP_PASSWORD` | `1234` | Unlocks the app (required) |
| `KILL_PASSWORD` | `0000` | Wipes every page on every device and shows a fake error |

Saving secrets in the dashboard takes effect right away. If it doesn't, redeploy.

> ⚠️ Add these in the dashboard as **Secrets**, not in `wrangler.toml`. Values in `wrangler.toml` would be public in the repo. Also tick **"Keep variables when deploying"** if your dashboard shows it, so each Git deploy keeps them.

### 3. (Optional) adjust limits

Add plain variables (Type: **Text**) to change the defaults. See [Settings reference](#settings-reference).

### 4. Open it

`https://filler.<your-subdomain>.workers.dev`, or the address shown on the Worker's page.

---

## Using the app

1. **Unlock** with your password. The top bar shows **"N of 20 pages left today"**.
2. **Add pages:** drag and drop, click to choose, paste (Ctrl/⌘+V), or **Take a photo** on a phone. Thumbnails are numbered in order. Up to 5 per upload by default.
3. **Instructions (optional):** e.g. *"My name is Sam, class 7B"*, *"show working"*, *"answer in Spanish"*. Name and date fields are only filled if you give the details here.
4. With 2+ pages, choose whether they're **connected** (see [Multi-page worksheets](#multi-page-worksheets)).
5. Click **Fill**. Each page takes roughly 10–60 seconds.
6. **Fix anything:**
   - Edit text in the list on the right. Switch between **Write / Check ✓ / Circle ◯**.
   - **Drag** an answer to move it. Drag the **blue corner** to resize.
   - **Double-click** empty space or use **+ Add answer**. Press **Delete** or click 🗑 to remove one.
   - Confidence tags (high / medium / low) show what to double-check.
7. Pick a **writing style** (two handwriting fonts, typed, typewriter) and **ink colour**.
8. **Ask about this page** (box under each page): type any question, e.g. *"explain question 3 step by step"* or *"is my answer to 2 right?"*, and press **Ask** or Enter. See [Ask about this page](#ask-about-this-page).
9. **Download PNG**, or **Download all**. The blue editing boxes aren't in the download.
10. **Remove** deletes a page **everywhere**. **Remove all pages** clears them all, on every device.

---

## Multi-page worksheets

When you upload 2 or more pages together, a checkbox appears: **"Pages are connected"** (on by default).

**Connected:** pages run **in the numbered order**, one at a time. For each page, the AI also writes a short summary of anything later pages might need: a reading passage, story facts, table data, definitions, its key answers. Each later page receives those summaries plus the earlier answers, as text. So:
- *Page 1: a story. Page 2: "Why did Mia hide the key?"* works.
- *"Use your answer to question 3"* across pages works, and uses your **edited** answer if you changed it before that page ran, on any device.
- **Re-run** on page 3 uses pages 1–2 as they are now.
- The server runs them in order by itself, so it doesn't matter if you close the app halfway.

**Not connected:** pages are filled independently, two at a time (faster).

**Limits of this approach:**
- Later pages get a **summary**, not the earlier image. A question needing the exact wording of a long passage may miss details. Paste the passage into **Instructions** for those.
- Same-page context (a passage and its questions on one page) always works best, because the AI sees the whole page at once.
- Only the most recent ~8,000 characters of earlier-page context are sent, to keep within the free allowance.

---

## Pages on every device

- **Saved online straight away.** When you click Fill, each page is uploaded, which takes a second or two. During that moment the browser asks *"Leave site?"* if you try to close it. After that, the page is safe.
- **Same pages everywhere.** Unlock the app on any device and you see every page: images, answers, edits and questions. Changes made on one device show up on the others within a few seconds.
- **Keeps going with everything closed.** Filling and questions run on the server. Close every device, come back later, and the results are waiting. Linked pages carry on in order.
- **Editing on two devices at once:** the last save wins. While you're typing or dragging on one device, it won't be overwritten by the other for a few seconds.
- **Remove** deletes a page on every device. **Remove all pages** clears everything.
- Pages stay until you remove them or use the kill password. Each page takes roughly 0.2–1 MB of storage on Cloudflare. Cloudflare's free plan includes a limited amount of Durable Object storage (see Cloudflare's *Durable Objects → Pricing/Limits* page), so remove old pages now and then if you keep hundreds.

---

## Ask about this page

Under every page there's an **Ask about this page** box.

- Ask anything about that page, for example *"Explain question 3 step by step"*, *"Is my answer to 2 right?"*, or *"What does the passage say about Mia?"*.
- The AI sees the page image **and the answers currently on it**, so it can check them.
- Answers appear below the box on every device. Like everything else, they're saved online and keep going if you close the app.
- **Add to page** writes `Q: … A: …` in a box at the **bottom of the page**. Several stack upward. Drag, resize or edit it like any answer. It's included in the PNG.
- Delete a question with ×. **Ask again** retries one that failed.
- **Each question counts as 1 page** toward the daily limit, since it uses the free AI the same way.

---

## Security and limits

### Passwords

| Typed on the lock screen | Result |
|---|---|
| `APP_PASSWORD` | Unlocks. Any number of devices can use the app at once. |
| Wrong password | "Wrong password." after ~1.2 s delay. |
| `KILL_PASSWORD` | Wipes **everything, on every device**, and shows a fake **"Internal Server Error"** page. |

- Passwords are **encrypted Cloudflare secrets**. They are not in the HTML, the JavaScript or this repo.
- The server checks the password on **every** AI request, not just at unlock. Skipping the lock screen gets nothing.
- Passwords are compared in **constant time**. While unlocked, the password is held only in memory and never saved in the browser.
- ⚠️ **A 4-digit PIN is weak.** There are only 10,000 combinations. The delay slows one-at-a-time guessing but not parallel guessing. Use 8+ characters with letters for real protection. That's only a secret change.
- With a **custom domain** you can add a Cloudflare **rate-limiting rule** on `/api/unlock` (Security → WAF). This isn't available on `*.workers.dev`.

### Kill password: what's deleted

Typing the kill password on **any** device wipes **everywhere**:

- **On the server:** every page, image, answer, edit and question, plus everything still being filled. Nothing is left.
- **The device it's typed on:** everything in memory, saved settings and instructions (`localStorage`, `sessionStorage`), site caches and service workers. Then it shows the fake error.
- **Every other device that has the app open:** within about 3 seconds it notices, wipes itself the same way, and shows the same fake error.
- **Devices that were closed:** next time they open and unlock, they clear their saved settings and instructions. There are no pages left to show.

It responds with the same delay as a wrong guess. **It can't delete:** PNGs already in someone's Downloads folder, browser history, or Cloudflare's request logs.

### Daily page limit

Default **20 pages per day**, resetting at **00:00 UTC** (the same time as the free AI allowance). The top bar shows what's left and turns red when low. Each filled page and each **Ask about this page** question counts as 1. Only successful ones count; failures are refunded. Change it with `DAILY_PAGE_LIMIT` (`0` = no cap).

### Auto-lock

The app locks itself after **5 minutes** with no activity, or when you come back after **more than 60 seconds** in another tab or app. Your pages are **hidden** until you enter the password again. Nothing is lost, and pages already being filled finish in the background. **Lock** in the top bar does the same instantly. Change the idle time with `IDLE_LOCK_MINUTES` (`0` = off).

### Max pages per upload

Default **5**. Extra files are skipped with a message. Change it with `MAX_PAGES_PER_UPLOAD` (`0` = no cap).

---

## Free AI limits and accuracy

**Free allowance:** Workers AI includes **10,000 neurons per day** free, resetting at 00:00 UTC. When it's used up, the app says so. You're never charged unless you move to the paid Workers plan yourself. Llama 4 Scout costs about 24,545 neurons per million input tokens and 77,273 per million output tokens (Cloudflare's pricing page). Expect very roughly a few dozen pages per day. Connected pages use a little more because they carry earlier-page text. The default 20-page daily cap keeps you inside the allowance. Exact usage is in the dashboard under **Workers AI**.

**Accuracy:** free open models are weaker than paid ones.
- Simple factual and maths answers are usually fine. Double-check *medium* and *low* confidence ones.
- **Placement** is the usual weak spot. Boxes can be a little off, so drag them. Sharp, flat, well-lit photos help a lot.
- If a page comes back badly, press **Re-run**. Results vary between runs.
- To try another model, set `AI_MODEL`, e.g. `@cf/google/gemma-3-12b-it` or `@cf/mistralai/mistral-small-3.1-24b-instruct`.

---

## Optional: Ollama on your own computer

[Ollama](https://ollama.com) runs models on your PC for free with no daily limit. Your computer must be **on** and reachable from the internet.

1. Pull a vision model (`qwen2.5vl` is good at locating things on a page):

   ```bash
   ollama pull qwen2.5vl:7b
   ```

2. Expose it with a free Cloudflare Tunnel:

   ```bash
   cloudflared tunnel --url http://localhost:11434 --http-host-header localhost:11434
   ```

3. Set the variable `OLLAMA_URL` to the printed `https://….trycloudflare.com` address, and optionally `OLLAMA_MODEL`.

While `OLLAMA_URL` is set, Ollama is used instead of Workers AI. The daily page cap still applies.

> ⚠️ A quick-tunnel address is public and changes on every restart. For permanent use, set up a named tunnel protected by Cloudflare Access.

---

## Settings reference

Worker → **Settings → Variables and Secrets**.

| Name | Type | Default | What it does |
|---|---|---|---|
| `APP_PASSWORD` | **Secret** | *(required)* | Unlock password. |
| `KILL_PASSWORD` | **Secret** | off | Wipe + fake error. |
| `DAILY_PAGE_LIMIT` | Text | `20` | Pages per day (UTC). `0` = unlimited. |
| `IDLE_LOCK_MINUTES` | Text | `5` | Auto-lock after this many idle minutes. `0` = off. |
| `MAX_PAGES_PER_UPLOAD` | Text | `5` | Max pages per upload. `0` = unlimited. |
| `AI_MODEL` | Text | `@cf/meta/llama-4-scout-17b-16e-instruct` | Workers AI model. |
| `OLLAMA_URL` | Text | off | Use Ollama at this address instead. |
| `OLLAMA_MODEL` | Text | `qwen2.5vl:7b` | Ollama model. |
| `MOCK` | Text | off | `1` = sample answers, no AI (for testing). |
| `MOCK_DELAY_MS` | Text | `0` | Testing only: how long mock answers take. |

Bindings (`AI`, `ASSETS`, `GUARD`) come from `wrangler.toml`. You don't add them by hand.

---

## Run and test locally

Requires Node.js 18+.

```bash
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

Set test passwords in `.dev.vars`. Keep `MOCK=1` to try it without AI.

```bash
npm run dev
```

- With the `[ai]` binding, `wrangler dev` needs a Cloudflare login (`npx wrangler login`), and real AI calls count toward your free allowance. For offline UI testing, copy `wrangler.toml` without the `[ai]` lines and run `npx wrangler dev -c <that file>` with `MOCK=1`.
- For a local Ollama, put `OLLAMA_URL=http://localhost:11434` in `.dev.vars`.

**Automated tests** (fake AI and fake Durable Object, no account needed):

```bash
npm test
```

There are 25 tests. They cover: the password and kill flows; the password check on every request; **shared pages** (a page added on one device appears on others with its image, sync sends only changes, edits and deletions reach other devices, Remove all, no duplicate on re-upload); the **background queue** (filled with no device connected, re-run, stuck pages retried, a page deleted mid-fill isn't brought back); **linked pages** run in order by the server with earlier-page context; the **kill password wiping everything and telling every device**; **ask about this page** (Workers AI, Ollama, validation); input validation; Workers AI and Ollama responses; coordinate scale detection; the JSON-mode retry; the daily-allowance message and refund; bad AI output; the daily cap; and the idle and upload settings.

**Deploy from your computer** (instead of Git):

```bash
npm run deploy
```

---

## Project structure

```
public/               the website (served as static assets)
  index.html          lock screen, upload panel, editor template
  styles.css          layout, light/dark, lock screen
  app.js              unlock / kill wipe / auto-lock, usage counter,
                      upload + sync with the server, ask about this page,
                      canvas editor, PNG export
src/                  the Worker (server side)
  worker.js           entry point: routes /api/*, serves public/
  unlock.js           POST /api/unlock
  pages.js            POST /api/pages: sync, add, edit, re-run, ask, delete (checks every input)
  ai.js               the AI step: Workers AI or Ollama, prompts, answer clean-up
  guard.js            Durable Object: stored pages, background queue, linked-page order,
                      daily cap, wipe counter
  auth.js             constant-time password checks
test/fill.test.js     automated tests
wrangler.toml         Worker config: assets, AI, Durable Object
.dev.vars.example     template for local secrets (.dev.vars is git-ignored)
```

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Build: "Could not detect a directory containing static files" | The build used a branch without this code, or an old `wrangler.toml`. Make sure the production branch is `main` and contains `public/` and `wrangler.toml`. |
| Build warns the Worker name doesn't match | Change `name = "filler"` in `wrangler.toml` to your Worker's name. |
| "This site isn't set up yet…" | Add the `APP_PASSWORD` secret. |
| "Daily limit reached" | Wait for 00:00 UTC, or raise `DAILY_PAGE_LIMIT`. |
| "Today's free AI allowance is used up" | Cloudflare's free AI quota is spent. Wait for 00:00 UTC, or use Ollama. |
| Badge says **AI not connected** | The `[ai]` binding is missing. Check `wrangler.toml` and redeploy. |
| "The AI didn't return usable answers" | **Re-run**. Use a sharper, flatter photo, one page per image. |
| Answers in the wrong spot | Drag or resize them. **Re-run** sometimes places them better. |
| A page says "Couldn't upload this page" | The app was closed or went offline during the upload. Add it again. |
| A page doesn't show on another device yet | Wait a few seconds (devices check every 3 s), or reload. |
| Secrets disappear after a Git deploy | Re-add them as **Secrets** (not Text) in the dashboard, and keep them out of `wrangler.toml`. |
