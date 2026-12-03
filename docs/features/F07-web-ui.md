# F07 — Web UI

| Phase | Rank | Effort | Depends on | Needed by |
|-------|------|--------|-----------|-----------|
| 1 Reach and control | 7 | L | F04, F06 | the UI parts of F10, F11, F13, F15, F22 |

## What it is

The main place to use and supervise Shitsuji from a browser: chat with live progress, tasks, approvals, the
agent's desktop with **Take control**, memory and skills, schedules, settings and usage. It is also a
`ChannelAdapter` (`web`), so it shares the thread with Telegram.

## Inspiration

- **nod:** the composer never blocks; text the model writes between tool calls shows as live status, not as
  messages; tasks show as compact cards that expand into steps and activity; approvals are cards whose buttons
  answer one approval by ID; the browser hand-off shows the live tab in chat; file previews are sandboxed
  (`srcdoc` iframe, no same-origin, no-network CSP); every local API request needs an owner key.
- **openfuse:** rich inline result cards (email, browser, PDF, plan); a follow-up queue; drafts kept on Stop;
  **Take control** opens the same browser session.
- **OpenMausBot / openbot:** a Computer panel with a live screen preview; memory editor with a change journal.

## Design

### Architecture

- **Frontend:** React + Vite + TypeScript in `packages/web`, built into static files that `core` serves.
- **Transport:** REST for reads and commands, one WebSocket per client for live events.
- **Shared types:** `packages/shared` (the `shitsuji-shared` submodule) holds the API and event types used by both sides, so they cannot drift.
- **Auth:** a single-owner access key, printed at first start and exchanged for an HTTP-only cookie (nod's
  model). Later: passkeys. All routes are owner-scoped even with one owner.

### Live events

`core` subscribes to the `EventBus` and forwards a filtered, redacted stream to connected clients:

| Event | UI effect |
|-------|-----------|
| `turn.status` | Working indicator, Stop button |
| `turn.text_delta` | Streaming reply |
| `tool.started` / `tool.finished` | Live status line ("Reading the invoice…") and a turn's activity entries |
| `approval.requested` / `approval.resolved` | Approval card appears / closes on every client |
| `task.updated` | Task card progress |
| `desktop.frame` | Thumbnail of the agent's screen (low rate) |

### Served by core (S63)

- **Static files (U2).** `core` serves the built web app at `/` on the same port as the API and the
  viewer, so the UI is one origin and needs no CORS. The folder is `api.webRoot`
  (`SHITSUJI_WEB_ROOT`); unset, it is `packages/web/dist` from source and `/app/web` in the core image.
  A request that matches no file falls back to `index.html` (client routes). `/api`, `/desktop` and
  `/health` are never shadowed, and a missing file with an extension is a 404 rather than the shell.
  Hashed files under `assets/` are cached for a year as immutable, `index.html` is `no-cache`, and
  other files are cached for an hour; content types follow the extension.
- **Sign-in (U3).** `POST /api/sign-in` with `{ "key": "…" }` checks the same owner key as the API
  and, on success, answers `{ signedIn: true, expiresAt }` and sets the `shitsuji_session` cookie:
  `HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`, plus `Secure` when TLS is configured. The cookie
  holds only an opaque token, backed by the same in-memory session map as the viewer's. A wrong key is
  a 401 after a short bounded delay, and the five-per-five-minutes throttle answers 429 with
  `Retry-After`. `POST /api/sign-out` clears the cookie and its session; `GET /api/session` is public
  and answers `{ signedIn, expiresAt? }` so the SPA can decide between the sign-in page and the chat.
- **API auth.** `/api/*` accepts either `Authorization: Bearer <owner key>` or the session cookie;
  `/api/health`, `/api/sign-in`, `/api/sign-out` and `/api/session` are public. `/api/events` accepts
  the cookie as well as the 30-second single-use ticket, so the socket can open straight from the
  signed-in page; a missing or foreign credential is 401 and the upgrade is closed. When the cookie
  authorizes the socket, its `Origin` must match the server, as on `/desktop/stream`: `SameSite=Strict`
  does not stop another port of the same host, so a foreign `Origin` is refused with 403.
- **Origin check.** Any POST, PUT, PATCH or DELETE that carries an `Origin` not matching the request's
  scheme and host is refused with 403 before any route runs, cookie or not.
- **Browser policy (S64).** `index.html` and every client-route fallback carry
  `Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; connect-src 'self';
  style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`.
  The built Vite assets, the events socket and the Computer tab's noVNC client (script, WebSocket,
  canvas and inline styles) all come from this origin and stay inside it. S66's sandboxed `srcdoc`
  preview will need `frame-src 'self'` added to this policy.
- **Transcript pages.** `GET /api/sessions/:id/messages?limit=…&before=<message id>` returns the
  newest `limit` messages, oldest first; `before` returns only the messages older than that id, so the
  chat can load earlier ones as the owner scrolls up.
- **The app shell (S63).** One bar lists **Chat** (`/`), **Computer** (`/computer`) and **Usage**
  (`/usage`); each is a real address, so Back and bookmarks work, and the sign-out sits in the bar.
  Under 640 px the bar becomes a fixed bottom tab bar. S67 fills Computer and Usage; a signed-in web
  request to `/desktop` redirects to `/computer`, while the standalone viewer keeps working for its
  own viewer cookie (U6).
- **Development.** `pnpm --filter @shitsuji/web dev` runs Vite with a proxy for `/api`, `/api/events`
  and `/desktop` to a local `core`, so the dev server and the built app use the same routes.

### Chat (S64)

- **One thread (U4).** The chat is the owner's main session, shared with Telegram. It loads the newest
  50 messages and pages older ones with `before` when the reader scrolls to the top.
- **Streaming and steering.** Replies appear as the model writes them (`turn.text_delta`), and a status
  line names the running tool in plain words ("Reading the page…"). The composer never blocks: Enter
  sends, and while a turn runs a message steers it instead of starting another. **Stop** calls the same
  cancel route the TUI uses.
- **Reconnects.** A dropped socket retries with a growing delay. On reconnection, and when the tab
  becomes visible again, the page refetches the transcript and checks the open turn, so a reply that
  finished during the drop is not lost.
- **Rendering (U1).** Markdown with code blocks and links; raw HTML is never rendered, and links open
- **Rendering (U1).** Markdown with code blocks and links; raw HTML is never rendered, and links open
  in a new tab without opener access. A reply may load an image only from this origin, `data:` or
  `blob:`; a remote image is shown as a plain link with its alt text, so a prompt-injected reply
  cannot report back just by being displayed.
- **Files and images (S66).** The composer attaches with a button, drag and drop, or paste. Images
  (PNG, JPEG, WebP or GIF, at most 5 MB) are written under the session's `sessions/<id>/images/` and
  sent to the model as image parts; the transcript stores only the reference. Other files (at most
  25 MB each and 50 MB per message) go to the workspace `handoff` folder and the message names the
  path the agent should read. The browser checks the limits first and core checks them again.
- **File previews (S66).** A reply can name a workspace file as a Markdown link or an inline code
  path; the chat shows a chip that opens an image, text or PDF preview, or downloads it with the
  original name and content type. Generated HTML is fetched as plain text and rendered only in a
  sandboxed `srcdoc` iframe with a no-network CSP: never a blob URL, never a same-origin document.
  The web app's CSP names that frame in `frame-src` (S64), so the preview is not blocked.
- **On load** the SPA asks the public `/api/session`, so a reload keeps the owner signed in.

### Approvals and activity (S65)

- **Approval cards.** The chat loads the pending approvals for the main session and adds a card when
  `approval.requested` arrives. A card names the action (tool and effect), the target and the reason,
  and answers one approval by id through `POST /api/approvals/:id`; `approval.resolved` removes it on
  every client, including when the same card was answered on Telegram. A reload brings back the cards
  that are still pending.
- **The "needs you" badge.** When a pending card is scrolled out of view, a badge above the composer
  says how many are waiting; it brings the thread back to the cards.
- **Tool steps.** Each reply shows its turn's tool calls as a compact, expandable list: the tool, a
  short target, the outcome and the time, from the `/api/activity` receipts. While a turn streams, the
  steps appear from `tool.started` / `tool.finished` as they happen.
- **Takeover requests.** `computer.request_takeover` and `browser.request_takeover` show a card whose
  **Open Computer** goes through `useComputerActions().openComputer({ takeControl: true })`, landing on
  `/computer?take=1` with the keyboard on Take control (S67); **Dismiss** clears it. The card labels
  the request as the agent's own words.

### Phone and install (S68)

- **Small screens.** The layout works from 360 px up: 16 px gutters, the tab bar at the bottom, and no
  sideways page scroll. Long words and targets wrap, code scrolls inside its block, and the usage
  tables use fixed columns that wrap. The app's content pane scrolls above the bar, so a long page
  ends above it rather than under it.
- **Light and dark** follow `prefers-color-scheme`; `color-scheme` is declared and two `theme-color`
  metas give the phone browser the matching bar colour. There is no in-app theme switch.
- **Install (U5).** The page links `/manifest.webmanifest` (`standalone`, scope `/`, 192 and 512 px
  icons plus a maskable one) and an Apple touch icon, so Edge and Chrome on Windows offer **Install**
  and Android offers **Add to home screen**. **No service worker is registered**, so nothing caches
  the API or a stale shell; offline use is not offered. The glyph icons are generated by
  `pnpm --filter @shitsuji/web icons` (Windows, System.Drawing) and committed, so a build only copies
  them.
- **Check.** A 360×740 browser pass over Chat, Usage and Computer in light and dark measured a 16 px
  gutter and a scroll width equal to the viewport; a component test validates the manifest fields and
  the PNG icons.

### Screens

| Screen | Content |
|--------|---------|
| **Chat** | Thread messages, streaming, attachments, choice buttons, approval cards, task cards, result cards; composer with queue; Stop |
| **Computer** | Live desktop (noVNC canvas, view-only by default), **Take control** / **Give back**, terminal history of workspace commands, file browser of the workspace and `handoff` volume |
| **Tasks** | Open and finished tasks; steps, activity, cost; Stop / Resume |
| **Schedules** | Routines and watches; pause, edit, run now; last runs ([below](#schedules)) |
| **Memory** | Notes by area with source quotes; edit, confirm, forget; archive; change journal |
| **Skills** | Built-in and learned skills; revisions and diffs; enable / disable |
| **Tools** | Registered tools by source (built-in, MCP, forged); proposals waiting for review ([F20](F20-tool-forge.md)) |
| **Usage** | Spend by day, session and purpose; limits; every action with its receipt ([F22](F22-observability-and-cost.md)) |
| **Settings** | Models and keys (write-only fields), channels and pairing, rules, quiet hours, approval level |

### Schedules

The design for the Schedules screen. Ideas from AbacusAI Bot (MIT, ideas only); the rules behind it are
[F16](F16-scheduler-and-routines.md).

- **One state per routine**, from one pure function over the routine and its runs (table-tested), first match
  wins:

  | State | When | Status line |
  |-------|------|-------------|
  | needs you | a run is waiting on an approval or a connection | "Needs you · {what it asks}" |
  | running | a run is open | "Running · {elapsed}" |
  | failed | the newest run failed and the routine is active | "Failed · {reason}" |
  | paused | paused | "Paused · {by you / after 3 failures / nothing new for a while}" |
  | ended | its end condition was met | "Ended · {date}" |
  | once / webhook / on demand / scheduled | otherwise, by trigger | "Once on {date}", "Webhook · fired 2× today", "On demand", "Weekdays at 08:00" |

  Each row has a coloured dot, but the status line always says the state too, and so does the link's
  accessible name.
- **Summary line** above the list: "{n} active · {n} fire today · {n} paused".
- **Routine page:** a header with **Run now**, **Edit** and an on/off switch; three cards, **Next**, **Last**
  (time and outcome) and **Trigger** (with the webhook URL and a copy button); the instruction, cut to six lines
  with "Show all"; the declared reach; the projected monthly cost; then the runs.
- **Runs:** newest first, with the outcome, time, the start of the report and the trigger. Opening one shows
  its transcript in a side panel (full width on a phone), **read-only**: "a report, not a conversation".
- **Schedule editor:** presets Hourly, Daily, Weekdays, Weekly, Once, On demand and Custom (a cron
  expression), with a **"Next: Tue 08:00"** preview and the same plain-English label the list uses. An
  expression that does not parse gets a field error naming what is wrong. Editing a routine whose cron is not a
  preset opens on Custom, unchanged.
- **"Run once now"** is ticked by default when you create a routine, so you see it work before its first fire.
- **Change it by talking to it:** a small chat box on the routine page ("every morning at 9 instead", "stop").
  Its turn can use only the `schedule.*` tools for that routine, and it goes through the same trust check as
  the chat.
- **Templates** to start from: morning brief, inbox triage, weekly review, page watch, bill reminder.
- **One "needs you" list** in the shell for everything waiting on you (chat approvals, task check-ins, and
  routine runs waiting on an approval), oldest first. An unattended run waiting on F11 must have somewhere to
  show up.
- **Edits made elsewhere:** if a routine changes while its edit form is open (from chat, or another tab),
  fields you have not touched take the new value, fields you edited are kept, and the form says "Changed
  elsewhere".

### Result cards

The agent can attach a structured result to a message (`ResultCard` with `kind: 'file' | 'table' | 'plan' |
'comparison' | 'browser_snapshot' | 'email_draft'`). The web renderer shows a rich card; other channels get a
text summary plus a file. Generated HTML previews render only in a sandboxed `srcdoc` iframe.

## Changes to existing code

The Ink TUI stays as an optional terminal client. Its bootstrap is replaced by an HTTP client of `core`.

## Acceptance criteria

- Chat, Stop, approvals and task cards work and stay in sync with Telegram.
- Take control lets you click and type in the agent's desktop, and Give back resumes the agent.
- Secrets typed in settings never come back from the API (only "configured: yes").
- Every API route rejects requests without the owner key.
- A routine paused after three failures shows "Paused · after 3 failures", and its runs list opens each failed
  run's transcript read-only.
- A routine run waiting on an approval appears in the "needs you" list.

## Risks and open questions

- The UI is the largest single piece of work. Build it in slices: chat + approvals first (M2), then Computer
  (M3), then Memory and Skills (M4), then Tasks and Schedules (M5).
- Mobile: a responsive web UI plus Telegram covers phones for now; a PWA manifest is cheap to add.
