# Page Filler

Upload a photo or scan of a page with questions (worksheet, homework, quiz, form). A free AI reads it, answers every question, and writes the answers onto the page where they belong. You can fix anything in the editor, then download the filled page as a PNG.

- **Free AI:** runs on **Cloudflare Workers AI** (Meta Llama 4 Scout, a model that can read images). It needs no API key and no credit card. You can also use **Ollama** on your own computer.
- **Password lock:** the app opens only with your password. A second **kill password** wipes everything the app holds in the browser and shows what looks like an ordinary server error.
- **Hosting:** Cloudflare Pages. Static HTML/CSS/JS plus two small Pages Functions.

---

## Contents

1. [How it works](#how-it-works)
2. [Deploy to Cloudflare (step by step)](#deploy-to-cloudflare-step-by-step)
3. [Using the app](#using-the-app)
4. [Passwords and the kill switch](#passwords-and-the-kill-switch)
5. [Free AI limits and accuracy](#free-ai-limits-and-accuracy)
6. [Optional: use Ollama on your own computer](#optional-use-ollama-on-your-own-computer)
7. [Settings reference](#settings-reference)
8. [Run it locally](#run-it-locally)
9. [Project structure](#project-structure)
10. [Troubleshooting](#troubleshooting)

---

## How it works

```
Browser (public/)                          Cloudflare Pages Functions (functions/)
─────────────────                          ───────────────────────────────────────
Lock screen ── password ─────────────────▶ /api/unlock   checks APP_PASSWORD / KILL_PASSWORD (secrets)
Pick/paste/photograph pages
Shrink image to ≤1568 px JPEG ───────────▶ /api/fill     checks password again, then asks the AI:
                                                           "answer each question, give its box (0–1000 scale)"
Canvas editor ◀── answers + boxes ─────── normalizes boxes to 0–1, drops broken entries
  draw text / ✓ / ◯ on the page
  drag, resize, edit, add, delete
Download PNG (made in the browser)
```

- The AI returns, for each question: the answer, where to write it (a box), and a kind: **write** text, **check** a box, or **circle** an option.
- The page drawing happens in your browser. The server never stores images or answers.
- Text shrinks and wraps to fit each box. One-line answers sit on the blank line; longer ones start at the top of the box.

---

## Deploy to Cloudflare (step by step)

You need a free Cloudflare account. No paid plan is required.

### 1. Create the Pages project from this GitHub repo

1. Go to **dash.cloudflare.com → Workers & Pages → Create → Pages → Connect to Git**.
2. Pick this repository (`filler`) and the `main` branch.
3. Build settings:
   - **Framework preset:** None
   - **Build command:** leave empty
   - **Build output directory:** `public`
4. Click **Save and Deploy**.

`wrangler.toml` already tells Cloudflare the output folder is `public` and adds the **Workers AI** binding (`AI`).

### 2. Set the passwords as encrypted secrets

The passwords are **not in the code**. Anyone can read a website's HTML and JavaScript, so they live only in Cloudflare.

1. Open your Pages project → **Settings → Variables and Secrets** (in some dashboard versions: **Settings → Environment variables**).
2. Click **Add**, set **Type = Secret** (encrypted), and add:

   | Name | Value |
   |---|---|
   | `APP_PASSWORD` | your unlock password (e.g. `1234`) |
   | `KILL_PASSWORD` | your kill password (e.g. `0000`) |

3. Add them for **Production** (and **Preview** if you use preview links).
4. **Redeploy** (Deployments → ⋯ on the latest → Retry deployment). Secrets only take effect on a new deployment.

> Once saved, a secret can't be read back, even by you. To change one, overwrite it and redeploy.

### 3. Check the AI binding

`wrangler.toml` adds it automatically. To confirm: **Settings → Bindings**. You should see **Workers AI** with variable name `AI`. If it's missing, click **Add → Workers AI**, name it `AI`, and redeploy.

### 4. Open your site

It will be at `https://<project-name>.pages.dev`. Enter your password and upload a page.

---

## Using the app

1. **Unlock** with your password.
2. **Add pages:** drag and drop, click to choose, paste a screenshot (Ctrl/⌘+V), or tap **Take a photo** on a phone. You can queue several pages at once.
3. **Instructions (optional):** e.g. *"My name is Sam, class 7B"*, *"show working for maths"*, *"answer in Spanish"*. Personal fields like name and date are filled only if you give the details here.
4. Click **Fill page(s)**. Each page takes roughly 10–60 seconds.
5. **Fix anything:**
   - Edit answer text in the list on the right.
   - Switch an answer between **Write**, **Check ✓** and **Circle ◯**.
   - **Drag** an answer on the page to move it. Drag the **blue corner square** to resize.
   - **Double-click** empty space to add an answer there, or use **+ Add answer**.
   - Select an answer and press **Delete**, or click 🗑.
   - Confidence tags (high / medium / low) show which answers to double-check.
6. Choose a **writing style** (two handwriting fonts, typed, or typewriter) and **ink colour**.
7. Click **Download PNG**, or **Download all** for several pages. The blue editing boxes are not in the download.
8. Click **Lock** (top right) to lock it again. Reloading the page also locks it.

---

## Passwords and the kill switch

### What happens

| You type | What happens |
|---|---|
| `APP_PASSWORD` | App unlocks. |
| Wrong password | "Wrong password." after a ~1.2 s delay. |
| `KILL_PASSWORD` | The app wipes its data, then shows a plain **"Internal Server Error"** page. |

The server checks the password on every AI request too. Someone who skips the lock screen and calls `/api/fill` directly still gets nothing, so strangers can't use up your AI allowance.

### What the kill password deletes

Everything this app keeps in that browser tab and site storage:

- uploaded page images and filled results held in memory
- saved settings and instructions (`localStorage`, `sessionStorage`)
- any site caches, IndexedDB databases and service workers for this site
- the page itself is replaced by the fake error

To make the wipe hard to spot, the kill password gets the same delay as a wrong guess, and the fake error looks like a generic web server error. Reloading the page shows the lock screen again, with everything gone.

**What it cannot delete** (no website can):

- PNGs you already **downloaded** (they're in your Downloads folder)
- your **browser history** (the site address)
- Cloudflare's own request logs (they record that requests happened, not the images)

The server stores nothing, so there is nothing to delete there.

### How secure is it?

- ✅ The passwords are encrypted Cloudflare secrets. They are not in the HTML, the JavaScript or this repo.
- ✅ Passwords are compared in constant time, so response timing doesn't reveal near misses.
- ✅ The password is kept only in memory while unlocked. It is never saved in the browser.
- ⚠️ **A 4-digit PIN is weak.** There are only 10,000 combinations. The 1.2 s delay slows one-at-a-time guessing, but a determined attacker can send many guesses in parallel. For real protection, use a **longer password** (8+ characters with letters). It's just a secret change; no code changes.
- ⚠️ If you add a **custom domain** to the project, you can also add a Cloudflare **rate-limiting rule** on `/api/unlock` (Security → WAF → Rate limiting rules). This isn't available on plain `*.pages.dev` addresses.

---

## Free AI limits and accuracy

**Free allowance:** Workers AI gives every account **10,000 "neurons" per day for free**, resetting at **00:00 UTC**. When it runs out, the app says *"Today's free AI allowance is used up"* until the reset. Nothing is ever charged unless you upgrade to the paid Workers plan yourself. How many pages that covers depends on image size and answer length. Llama 4 Scout costs about 24,545 neurons per million input tokens and 77,273 per million output tokens (Cloudflare pricing page), so expect very roughly a few dozen pages per day. Check exact use in the dashboard under **Workers AI**.

**Accuracy (be realistic):** free open models are weaker than paid ones like Claude or GPT:

- **Answers:** usually fine for simple factual and maths questions. Check harder ones, especially anything marked *medium* or *low* confidence.
- **Placement:** the most common problem is an answer box that's a little off. That's why the editor lets you drag and resize. Clear, flat, well-lit photos help a lot.
- If a page comes back badly, press **Re-run**. Results vary between runs.

**Try a different model:** set `AI_MODEL` (see [Settings reference](#settings-reference)) to another Workers AI model that accepts images, for example `@cf/google/gemma-3-12b-it` or `@cf/mistralai/mistral-small-3.1-24b-instruct`, and redeploy.

---

## Optional: use Ollama on your own computer

[Ollama](https://ollama.com) runs AI models on your own PC for free, with no daily limit. The catch: **your computer must be on**, and Cloudflare must be able to reach it over the internet.

1. Install Ollama and pull a vision model. `qwen2.5vl` is good at locating things on a page:

   ```bash
   ollama pull qwen2.5vl:7b
   ```

2. Expose Ollama with a Cloudflare Tunnel (free):

   ```bash
   cloudflared tunnel --url http://localhost:11434 --http-host-header localhost:11434
   ```

   It prints an address like `https://something.trycloudflare.com`.

3. In your Pages project, add the variable `OLLAMA_URL` = that address (and optionally `OLLAMA_MODEL`), then redeploy.

When `OLLAMA_URL` is set, the app uses Ollama instead of Workers AI. Remove it to switch back.

> ⚠️ A quick tunnel address is public: anyone who finds it can use your Ollama. It changes every time you restart `cloudflared`, so you must update `OLLAMA_URL` each time. For a permanent setup, use a named Cloudflare Tunnel protected with Cloudflare Access.

---

## Settings reference

Set these in **Pages project → Settings → Variables and Secrets**, then redeploy.

| Name | Type | Required | Default | What it does |
|---|---|---|---|---|
| `APP_PASSWORD` | Secret | **Yes** | none | Unlock password. Without it, the app refuses to unlock. |
| `KILL_PASSWORD` | Secret | No | none (disabled) | Wipes the app and shows a fake error. |
| `AI_MODEL` | Variable | No | `@cf/meta/llama-4-scout-17b-16e-instruct` | Workers AI model to use. |
| `OLLAMA_URL` | Variable | No | none | If set, use Ollama at this address instead of Workers AI. |
| `OLLAMA_MODEL` | Variable | No | `qwen2.5vl:7b` | Ollama model name. |
| `MOCK` | Variable | No | none | `1` returns sample answers without calling any AI (for testing the editor). |
| `AI` | Binding | Yes (unless Ollama) | from `wrangler.toml` | The Workers AI binding. |

---

## Run it locally

Requires Node.js 18+.

```bash
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` to set your test passwords. Keep `MOCK=1` to try the editor without AI.

```bash
npm run dev
```

Then open http://localhost:8788.

- Calling **real Workers AI** locally needs you to be logged in to Cloudflare (`npx wrangler login`). Local AI calls count against the same free daily allowance.
- To use a local **Ollama** instead, put `OLLAMA_URL=http://localhost:11434` in `.dev.vars`.

**Tests** (fake AI backends, no account needed):

```bash
npm test
```

They cover: unlock with the right, wrong, kill and missing password; the password check on `/api/fill`; Workers AI responses given as objects and as text in code fences; coordinate scale detection; retrying without JSON mode; the daily-limit message; bad AI output; and the Ollama provider.

**Deploy from your computer** instead of GitHub (optional):

```bash
npm run deploy
```

---

## Project structure

```
public/                 ← the website (what Cloudflare serves)
  index.html            lock screen, upload panel, page editor template
  styles.css            layout, light/dark theme, lock screen
  app.js                unlock + kill wipe, upload queue, image resizing,
                        canvas editor (draw/move/resize/add), PNG export
functions/api/          ← Cloudflare Pages Functions (server side)
  unlock.js             POST /api/unlock: checks password / kill password
  fill.js               POST /api/fill: calls Workers AI or Ollama, cleans up answers
lib/auth.js             constant-time password check shared by both functions
test/fill.test.js       automated tests with fake AI
wrangler.toml           Pages config + Workers AI binding
.dev.vars.example       template for local secrets (.dev.vars is git-ignored)
```

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "This site isn't set up yet…" on the lock screen | `APP_PASSWORD` isn't set. Add it as a secret and **redeploy**. |
| Badge says **AI not connected** | Add the Workers AI binding named `AI` (Settings → Bindings) and redeploy. |
| "Today's free AI allowance is used up" | Free daily neurons are spent. Wait for 00:00 UTC, or use Ollama. |
| "The AI didn't return usable answers" | Press **Re-run**. Try a sharper, flatter, better-lit photo, or crop to one page. |
| Answers in the wrong spot | Drag or resize them in the editor. Re-run sometimes places them better. |
| Correct password says "Wrong password" | Secrets need a redeploy after changes. Check for stray spaces in the value. |
| "Can't reach Ollama" | Your computer is off, Ollama isn't running, or the tunnel address changed. |
| Handwriting font looks plain | The fonts load from Google Fonts. Check your connection or ad-blocker. |
