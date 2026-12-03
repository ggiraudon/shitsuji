# Sixth pass plan: a web UI to use Shitsuji every day

> **Status:** planned (S63–S69).

Until now the only way to use Shitsuji is Telegram (and the TUI). That has kept the work on the backend:
security, policies and the sandbox, without real use to tell us what matters. This pass builds the first
slice of the web UI ([F07](features/F07-web-ui.md)) so the owner can **use Shitsuji for real tasks from a
browser**, then puts it into daily use and lets what that turns up reorder the plan.

It replaces the sixth pass planned earlier (F12 vault, F18 mail and MCP, F13 memory, plugin M1–M2), which
moves after this one, re-ranked by what live use finds.

As before, each step is a GitHub issue (under F07), every commit passes `pnpm check`, and
[PROGRESS.md](PROGRESS.md) is ticked in the commit that makes a criterion true.

**Done when**, with the Compose stack:

- `http://127.0.0.1:3001/` asks for the owner key once, then shows the chat;
- you can chat with streaming replies, see what the agent is doing as it works, stop it, and send a message
  while it works;
- approval cards appear in the chat, and answering one in the browser or in Telegram closes it in both;
- you can attach an image or a file to a message, and open the files the agent produces;
- everything is in one app: **Chat**, **Computer** (the agent's live desktop, with Take control) and
  **Usage** are tabs of the same page, and on a wide screen the desktop can sit beside the chat;
- it works on a phone browser and installs as an app on Windows and Android (no push service);
- you have used it for real tasks for a few days, and every problem found is an issue.

**Not in this pass:**

- A native desktop client (Tauri or Electron). The installable web app covers Windows for now; a native
  shell comes later if the tray, hotkey or notifications are missed.
- The rest of F07: Tasks, Schedules, Memory, Skills, Tools and Settings screens. They come with their
  features, or sooner if live use asks for them.
- Push notifications when the browser is closed (needs a push service; Telegram covers it).
- Remote access beyond your LAN (D2).

## The browser work still open

- **S59** (committing steps, #118) is finished first: its Docker test must be green.
- **S61 and S62** fold into S69: the browser is exercised by real tasks through the web UI instead of a
  separate scripted check. S61's eval scenarios and performance targets move to a later pass.
- **#136** (trust check for `computer.act` outside actions in the browser) is implemented on the
  `fix-136` branch: committing pixel input in Chromium goes through the F09 classifier and trust path.
  Its Docker check is pending the owner's approval; it does not block this pass.

## Decisions

Proposed by Claude on 2026-11-30 for the owner to overrule; recorded in
[05-open-questions.md](05-open-questions.md#sixth-pass-web-ui-proposed-2026-11-30).

| # | Question | Proposal |
|---|----------|----------|
| U1 | Stack | **React + Vite + TypeScript** in `packages/web`, as F07 says. Plain CSS with custom properties (light and dark); no UI framework. Markdown through a renderer with raw HTML off |
| U2 | Served by | **`core`**, as static files at `/` with a fallback to `index.html`, on the same port as the API and viewer. One origin, so no CORS |
| U3 | Sign-in | The **owner key once**, exchanged for an HttpOnly, SameSite=Strict session cookie, the same as the viewer's (S51). `/api/*` and the events socket accept that cookie as well as the Bearer key; requests that change state also need a matching `Origin` |
| U4 | One chat | The web UI shows the **owner's main thread**, the same one Telegram uses. No list of chats yet |
| U5 | Installable app | A **web app manifest** and icons, no service worker caching of the API, and no push service |
| U6 | Where the desktop lives | **A Computer tab of the app**, not a separate page: the same noVNC client and cookie-gated relay as the viewer (S51), inside the React app. On a wide screen it can also dock beside the chat. `/desktop` stays until the tab works, then redirects to it |

## Target additions

```
packages/web/              React + Vite app (new workspace package)
  src/api/                 typed client over @shitsuji/shared (REST + events socket)
  src/chat/                messages, composer, live status, approval cards
  src/shell/               the tab bar (Chat, Computer, Usage) and routes
  src/pages/               Chat, Computer (live desktop, docked view), Usage, Sign in
packages/core/src/interfaces/http/
  webApp.ts                static files, SPA fallback, cookie sign-in for the API
```

## Steps

#### S63. The web package and sign-in

- `packages/web` with React, Vite and TypeScript, in the pnpm workspace; `pnpm build` builds it, `pnpm check`
  type-checks, lints and tests it (Vitest + Testing Library), and the core image includes the built files.
- `core` serves them at `/` (U2). A sign-in page takes the owner key and sets the session cookie (U3);
  `/api/*` and `/api/events` accept the cookie; a wrong key is refused with a delay; sign out clears it.
- The **app shell**: a top bar with the tabs **Chat**, **Computer** and **Usage** (a bottom bar on a phone),
  each with its own address (`/`, `/computer`, `/usage`) so Back and bookmarks work. Computer and Usage
  start as placeholders that S67 fills.
- `pnpm --filter @shitsuji/web dev` runs Vite with a proxy to a local `core`.
- *Check:* API tests: the cookie opens `/api/*` and the socket, a request without it is 401, a POST with a
  foreign `Origin` is 403; a component test of the sign-in page.

#### S64. Chat

- The main thread's history, newest at the bottom, loading older messages on scroll.
- A composer that never blocks: sending while a turn runs steers it, as the API already does.
- Streaming replies from `turn.text_delta`; a live status line ("Reading the page…") from tool events; Stop.
- The socket reconnects and the page resyncs the open turn after a drop or a sleeping laptop.
- Markdown with code blocks, links opening in a new tab, no raw HTML (U1).
- *Check:* component tests with a fake socket: streaming, Stop, steer, reconnect and resync.

#### S65. Approvals and activity

- Approval cards in the chat from `approval.requested`, with the action, the target and the reason, and
  Approve / Deny. `approval.resolved` closes the card on every client, including when answered on Telegram.
- A badge for pending approvals when the card is scrolled away.
- Each turn's tool steps as a compact, expandable list under the reply (name, short target, outcome, time).
- *Check:* component tests; an API test that an answer from the browser resolves the same approval Telegram
  shows.

#### S66. Files and images

- Attach images and files to a message (button, drag and drop, paste). Images reach the model as image
  parts (#106 parts 2–3); other files land in the workspace `handoff` folder and the message says where.
- Files the agent produces or names in the workspace open as previews (images, text, PDF) or download.
  Generated HTML opens only in a sandboxed `srcdoc` iframe (F07).
- *Check:* an image attached in the browser is described by the agent (recorded fixture); a file the agent
  writes downloads with the right name and type.

#### S67. The Computer tab and usage

- The **Computer** tab (U6) shows the agent's live desktop in the app, using the viewer's noVNC client and
  relay (S51), not an iframe of `/desktop`. It is watch-only until you press **Take control**; a strip above
  it says who has control and offers **Give back**. The picture scales to fit, keyboard and pointer go to it
  only while you have control, and it connects only while visible.
- **Side by side:** on a screen wide enough (1,280 px and up), a toggle docks the desktop to the right of the
  chat, so you can talk to the agent and watch it work at once. The choice is remembered on that device.
- A takeover request in the chat (`computer.request_takeover`, `browser.request_takeover`) has an **Open
  Computer** button that switches to the tab, or opens the docked view, ready to take control.
- `/desktop` redirects to `/computer` once the tab is in place.
- A **Usage** page: spend this month against the limit, by day and by purpose (`/api/usage`), and recent
  actions with their receipts (`/api/activity`).
- *Check:* component tests (watch-only by default, Take control and Give back, docked view); the relay still
  refuses a request without the session cookie.

#### S68. Phone and install

- The layout works from 360 px wide up, with a 16 px gutter and no sideways scrolling; light and dark
  follow the system.
- The web app manifest and icons (U5): "Install" in Edge or Chrome on Windows, "Add to home screen" on
  Android.
- *Check:* a viewport test at 360 px; the manifest validates.

#### S69. Live use

- The owner uses the web UI for real tasks over a few days: questions, research, the browser, a document in
  the workspace, an approval, a takeover sign-in. This takes over S62's live check of the browser.
- Each problem or missing piece becomes an issue (`live-use` label). Claude groups them and proposes the
  next pass from them.
- README, AGENTS (commands), `docs/README.md` and this plan's status are updated.

## Things you'll need to provide

| Step | What |
|------|------|
| S63 | Nothing new: the owner key you already have |
| S69 | A few days of using it for real, and a note of what gets in the way |
