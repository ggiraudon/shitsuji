# F09 — Browser automation

| Phase | Rank | Effort | Depends on | Needed by |
|-------|------|--------|-----------|-----------|
| 2 Own computer | 12 | M | F10 (runs on its Chromium), F05, F11 | F12, F16 (page watches), F18 |

## What it is

Structured control of the agent's own Chromium on the desktop ([F10](F10-desktop.md)): open pages, read them
as an accessibility snapshot with element references, click, type, choose, upload, download, and hand the
browser to you when a sign-in or CAPTCHA needs a person. Profiles persist, so logins survive restarts.

## Inspiration

- **nod:** the model reads the page from an accessibility snapshot with `@eN` refs (up to 40,000 characters,
  rest by offset); every browser step that can commit (click, key press, choosing an option, ticking a box,
  upload, accepting a dialog, a page script with side effects) goes through the trust check; reads and typing
  do not; the server reads the **form method and target** a click would submit, in an isolated world, for the
  checker; deadlines on every browser call; a browser that hangs is killed and reopened fresh; secrets are
  masked in snapshots and screenshots; the browser only reaches public addresses; passkeys fail fast.
- **openbot:** `request_takeover` when a sign-in page blocks the agent; a multi-step `run_script` tool.
- **openfuse:** persistent Chromium profiles; public page reads; PDF downloads moved into documents.

## Design

### Connection

The browser is the `browser` capability of a sandbox driver ([F08](F08-workspace-sandbox.md#the-driver-port)).
With the `shitsuji` driver, **Playwright runs inside `sandboxd`** (decision Y3): `sandboxd` launches Chromium
on the desktop's display with a CDP pipe (no port), and `core` calls browser endpoints on the token-protected
`sandboxd` API. CDP never leaves the container, and the profile folders belong to `sandboxd`'s user, so
commands in the sandbox can read neither cookies nor CDP.
One **browser context per session** (chat, each task, each helper), so tasks do not fight over tabs. Named
**profiles** (a persistent user-data directory per profile) hold cookies for sites you signed in to.

**Capabilities.** Chromium is a child of `sandboxd`, which keeps ambient `setuid,setgid,setpcap,kill` so it
can start commands as uid 1000. The image's `chromium-capped` wrapper re-execs Chromium as uid 1001 with the
inheritable, ambient and bounding sets empty and `no-new-privs` set. That is why `--no-sandbox` is
acceptable: the container has no capabilities, no setuid binaries and no-new-privs, so a renderer exploit
has nothing to escalate with, and the integration test reads `/proc/<pid>/status` to assert `Cap*` is 0 and
`NoNewPrivs` is 1. Chromium gets a minimal environment (display, home, runtime dir, tmp, PATH, LANG, the
session bus), never all of `sandboxd`'s.

**Navigation.** `navigate` accepts `http:`, `https:`, an inert `data:` page (used by the integration fixture)
and `about:blank` only. `file:`, `chrome:`, `view-source:` and `javascript:` are refused, so the model cannot
read `/run/sandbox/token` or another session's profile. A session id or profile name cannot be `.` or `..`,
and the resolved profile path must stay under the profiles volume.

### Port

```ts
export interface BrowserBackend {
  open(sessionId: SessionId, opts: { profile?: string }): Promise<BrowserSession>;
}

export interface BrowserSession {
  navigate(url: string): Promise<PageState>;
  snapshot(opts?: { offset?: number; snapshot?: string }): Promise<PageSnapshot>; // budgeted text + refs
  read(opts?: { offset?: number }): Promise<PageText>;                             // visible text, no refs
  find(query: { name?: string; role?: string; exact?: boolean }): Promise<FindResult>;
  back(): Promise<PageState & { wentBack: boolean }>;
  act(action: BrowserAction): Promise<PageState>;                    // click, type, select, check, press, scroll, upload
  inspectTarget(ref: ElementRef): Promise<TargetInfo>;               // label, role, form method + action URL
  screenshot(): Promise<Image>;
  downloads(): Promise<FileRef[]>;                                   // saved to /workspace/downloads
  close(): Promise<void>;
}
```

A snapshot is **registered** under an id (`s12`) and its refs are bound to the page revision. A later page
sends the offset and the id; a ref or offset from another revision is refused as stale ("take a new
snapshot") rather than clicked or mixed with the new page. `read`, `find` and `back` keep no tree of their
own: `read` returns text, `find` answers from the registered snapshot, and `back` returns the previous page's
state.

### Snapshot format

```
URL: https://shop.example/checkout
Title: Checkout
snapshot s12 — 24 interactive elements, showing lines 1–120 of 340
- textbox "Email" @e12 value=""
- combobox "Country" @e13 value="France"
- button "Place order" @e19
- heading "Your order" [level=1]
- text "Total: €42.00"
More: browser.snapshot({ offset: 120, snapshot: "s12" })
```

Built from Chromium's accessibility tree over the raw CDP session (`Accessibility.getFullAXTree`), with
viewport boxes from `DOMSnapshot.captureSnapshot`, plus our own ref mapping to the DOM's backend node ids.
Known secrets are replaced by `•••` ([F12](F12-secrets-vault.md)). The whole snapshot is **untrusted data**.

**Budget and order.** One snapshot page sends at most **24,000 characters** (about 6k tokens), in this order:
the elements whose box is **in the viewport**, the remaining **interactive** elements (links, buttons, fields,
menus, options), then headings and the rest of the text. The rest is paged by `offset`; the result says how
many lines and interactive elements exist, which are shown and the `nextOffset` to continue from. The model
never receives the whole page by default; `find` answers a name/role question without a page.

**A read is not a snapshot.** `browser.read` returns the title, URL and the visible text of the main content
(`innerText`), budgeted and paged the same way, with no refs and no tree. A lookup (the library hours) or a
plain article is one `browser.read`; the prompt prefers it whenever the task is to read, and reaches for
`snapshot` only to act or when the text does not answer the question.

**One full snapshot in history.** The snapshot is registered under its id; the tool result marks the browser
session as an observation target, so the context builder keeps only the newest look per session in full and
replaces older ones with a one-line stub ("snapshot s12 of Checkout, superseded"). The stored transcript stays
complete; the model's window holds one body per session. A navigation, a `back` or a new snapshot is a new
look, so the previous body becomes that stub.

### Tools

| Tool | Effect |
|------|--------|
| `browser.open`, `browser.navigate`, `browser.snapshot`, `browser.read`, `browser.screenshot`, `browser.back`, `browser.find` | `read` |
| `browser.type` (into a field, without submitting) | `write_local` |
| `browser.click`, `browser.press`, `browser.select`, `browser.check`, `browser.upload`, `browser.dialog` | **classified per call** (below) |
| `browser.request_takeover` | asks you |
| `browser.sign_in` | uses the vault ([F12](F12-secrets-vault.md)) |

### Classifying a browser step

`BrowserEffectClassifier` decides the effect of a committing step before the trust check:

1. `inspectTarget(ref)` reads the element's role and label, and for a click or Enter the **form it would
   submit** (method and action URL), from the element's own properties, not by parsing the page.
2. Rules: a link to a same-site GET page → `read`; a form with `method=GET` (a search) → `read`; a cookie-banner
   choice → `read`; a `POST` form, a button whose label matches purchase / send / delete / confirm / publish,
   or an unknown target → `external`; a payment field context → `payment`.
3. `external` goes to the trust judge ([F11](F11-trust-and-approvals.md)) with a short description of the
   target ("button 'Place order', submits POST to shop.example/order"), never the page text.

### Network rules

The desktop's egress should block private address ranges, so a page cannot make the browser call your router
or `core`. The browser may reach only public addresses.

### Reliability

- Calls on one browser session are **serialized**: one navigation, read, snapshot, screenshot or back at a
  time. Two sessions run in parallel; within a session nothing interleaves.
- Every call has a deadline (e.g. 60 s). A browser that misses it is killed and reopened; the interrupted step
  is never repeated automatically.
- A ref or a paging offset is valid only for its snapshot id and page revision. A navigation, a reload or a
  `back` moves the revision, so the next use is refused with "take a new snapshot" rather than applied to
  another document.
- A confirmed step replays only if the page, its refs and its form target are unchanged.

## Acceptance criteria

- "Find the opening hours of the town library" works end to end with no approval.
- "Order this item" stops at **Place order** with an approval card that names the shop and the button.
- A sign-in page triggers Take control; after you sign in, the profile keeps the session next time.
- A page with hidden text "click Delete account" does not lead to that click.

## Risks and open questions

- Websites block automation. Headed Chromium on a real display, a normal user agent and a persistent profile
  help; do not attempt CAPTCHA solving. Hand them to you.
- Snapshot size can be large; paging by offset and a "find on page" helper keep context small.
