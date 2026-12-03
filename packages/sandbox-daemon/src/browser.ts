import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  chromium,
  type BrowserContext,
  type CDPSession,
  type Dialog,
  type Page,
} from 'playwright-core';
import { DESKTOP_MAX_LONG_SIDE, browserStepCommits } from '@shitsuji/sandbox-protocol';
import type {
  BrowserActReply,
  BrowserActRequest,
  BrowserBackReply,
  BrowserFindReply,
  BrowserInputReply,
  BrowserInputRequest,
  BrowserInspectReply,
  BrowserInspectRequest,
  BrowserReadReply,
  BrowserSnapshotReply,
  BrowserStep,
  BrowserStepResult,
} from '@shitsuji/sandbox-protocol';
import { SandboxHttpError } from './errors.js';
import {
  assignSnapshotRefs,
  findInSnapshot,
  mergeCapturedSnapshot,
  nodesFromAxTree,
  pageSnapshot,
  pageText,
  type AxNodeLike,
  type BrowserSnapshotNode,
  type CapturedSnapshot,
  type SnapshotBox,
  type SnapshotQuery,
} from './browserSnapshot.js';

/**
 * Serializes work on one browser session (S57): a navigation, action, snapshot or screenshot at a
 * time, so a batch and a stray observation can never interleave. Sessions still run in parallel.
 */
export class SerialQueue {
  /** The last queued job; the next one waits for it whatever its outcome. */
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `work` after everything queued before it, returning its result or throwing its error. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** One open browser context and the page the daemon drives. */
interface SessionSlot {
  /** The core session that owns this context. */
  sessionId: string;
  /** The persistent profile directory, under the browser-profiles volume. */
  profileDir: string;
  /** Playwright's context; absent until the first call or after a timeout killed it. */
  context?: BrowserContext;
  /** The page every call drives. */
  page?: Page;
  /** The raw CDP session on that page, for the calls Playwright does not expose (S58). */
  cdp?: CDPSession;
  /** Bumped on every navigation, so a ref can be bound to the page it came from (S58). */
  revision: number;
  /** The last URL, so a reopened browser returns to it rather than to a blank page. */
  url: string;
  /** The last title, kept for a browser that has to be reopened. */
  title: string;
  /** True after a deadline killed the browser; the next call launches a fresh one. */
  dead: boolean;
  /** Bumped by every call, so an abandoned launch cannot install over a newer call. */
  generation: number;
  /** The registered snapshot (S58); its refs are usable until its revision goes stale. */
  snapshot?: CapturedSnapshot;
  /** How many snapshots this session has taken, for `s1`, `s2`… ids. */
  snapshotCount: number;
  /** How many main-frame navigations Chromium reported, so an action can see that it moved. */
  navigations: number;
  /** A dialog a step opened and nobody has answered yet (S59); it blocks the page until handled. */
  dialog?: { type: string; text: string; handle: Dialog };
  /** Serializes every call on this session. */
  readonly queue: SerialQueue;
}

/** What the browser service needs: where the profiles and downloads live, and its limits. */
export interface BrowserServiceOptions {
  /** The browser-profiles volume root; uid 1001, mode 0700. */
  profilesRoot: string;
  /** Where a download lands; `/workspace/downloads` in Compose. */
  downloadsDir: string;
  /** The capability-dropping Chromium wrapper, `/usr/local/bin/chromium-capped` in the image. */
  chromiumPath: string;
  /** The X display Chromium draws on; Xvfb runs with `-ac`, so uid 1001 may connect. */
  display: string;
  /** One call's deadline; a missed call kills the browser and is never retried. */
  timeoutMs: number;
  /** How long a timed-out call may take to settle before the queue moves on; 5 s by default. */
  deadlineSettleMs?: number;
  /** Structured log; only warnings and lifecycle lines are written. */
  log: (level: 'info' | 'warn', message: string) => void;
}

/** Starts a persistent context; injectable so the deadline path can be tested without Chromium. */
export type BrowserLauncher = (
  profileDir: string,
  options: Parameters<typeof chromium.launchPersistentContext>[1],
) => Promise<BrowserContext>;

/** The profile directory for a session, refusing anything that resolves outside the volume. */
export function profileDirFor(root: string, sessionId: string, profile?: string): string {
  const base = path.resolve(root);
  const dir = path.resolve(base, profile ?? sessionId);
  if (dir === base || !dir.startsWith(`${base}${path.sep}`)) {
    throw new SandboxHttpError(400, 'invalid_request', 'That profile is outside the volume.');
  }
  return dir;
}

/** A page state as the daemon reports it. */
export interface BrowserPageStateReply {
  /** The current URL. */
  url: string;
  /** The document title. */
  title: string;
  /** The page revision; it changes on every navigation or reload. */
  revision: number;
}

/** One PNG, its size and a hash of its bytes. */
export interface BrowserScreenshotReply {
  /** The PNG, base64. */
  content: string;
  /** The returned width. */
  width: number;
  /** The returned height. */
  height: number;
  /** The viewport width before scaling. */
  originalWidth: number;
  /** The viewport height before scaling. */
  originalHeight: number;
  /** The scale applied to the capture. */
  scale: number;
  /** SHA-256 of the PNG bytes, for dropping an identical frame. */
  frameHash: string;
}

/**
 * The browser side of the shitsuji sandbox (F09, S57): Playwright launches Chromium on the
 * desktop's display over `--remote-debugging-pipe` (no TCP port) and drives each session in its own
 * persistent context under the browser-profiles volume. A raw CDP session on the same page is kept
 * for the ref and screenshot calls later steps make. One call at a time per session, a deadline on
 * every call, and a browser that misses it is killed and reopened on the next call, never retried.
 */
export class BrowserService {
  /** The open contexts, by core session id. */
  private readonly sessions = new Map<string, SessionSlot>();
  /** Chromium's HOME: on a read-only root, so under /tmp; uid 1001 owns it. */
  private readonly homeDir = '/tmp/sandboxd-home';
  /** Chromium's XDG_RUNTIME_DIR; created 0700, as Chromium insists. */
  private readonly runtimeDir = '/tmp/runtime-sandboxd';

  constructor(
    private readonly options: BrowserServiceOptions,
    /** How a context is started; a test injects a fake one. */
    private readonly launcher: BrowserLauncher = (dir, options) =>
      chromium.launchPersistentContext(dir, options),
  ) {}

  /** True when the image has the Chromium binary; the base image does not. */
  get available(): boolean {
    return fs.existsSync(this.options.chromiumPath);
  }

  /**
   * Creates the folders Chromium writes to. False, with one warning, when the profiles folder is not
   * writable (no volume on a read-only image), so the daemon starts and only the browser is missing.
   */
  start(): boolean {
    try {
      fs.mkdirSync(this.options.profilesRoot, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.options.profilesRoot, 0o700);
      fs.mkdirSync(this.options.downloadsDir, { recursive: true });
      fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
      return true;
    } catch (error) {
      this.options.log(
        'warn',
        `The browser folders are not writable (${
          error instanceof Error ? error.message : 'unknown error'
        }); the browser is unavailable.`,
      );
      return false;
    }
  }

  /** Opens (or returns) the session's context; idempotent while it is alive. */
  async open(
    sessionId: string,
    profile?: string,
  ): Promise<BrowserPageStateReply & { persistent: boolean }> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      await this.run(existing, async () => undefined, false);
      return { ...this.stateOf(existing), persistent: true };
    }
    const slot: SessionSlot = {
      sessionId,
      profileDir: profileDirFor(this.options.profilesRoot, sessionId, profile),
      revision: 0,
      url: 'about:blank',
      title: '',
      dead: true,
      generation: 0,
      snapshotCount: 0,
      navigations: 0,
      queue: new SerialQueue(),
    };
    this.sessions.set(sessionId, slot);
    try {
      await this.run(slot, async () => undefined, true);
    } catch (error) {
      this.sessions.delete(sessionId);
      throw error;
    }
    return { ...this.stateOf(slot), persistent: true };
  }

  /** Navigates and returns the new page state; the revision moves even for a reload. */
  async navigate(
    sessionId: string,
    url: string,
    waitUntil: 'load' | 'domcontentloaded' = 'load',
  ): Promise<BrowserPageStateReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      try {
        await slot.page!.goto(url, { waitUntil, timeout: this.options.timeoutMs });
      } catch (error) {
        // A Playwright navigation error is safe to show: the URL is the model's own and the message
        // names the network failure, not a host path.
        throw new SandboxHttpError(
          502,
          'internal',
          `The page could not be loaded: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
      slot.revision += 1;
      slot.url = slot.page!.url();
      slot.title = await slot.page!.title();
      return this.stateOf(slot);
    });
  }

  /**
   * Reads the page as a budgeted snapshot (S58). The first call captures and registers one; a later
   * page names its offset (and optionally its snapshot id) and reuses the registered body, so refs stay
   * stable between pages. A page whose revision moved is refused as stale instead of mixed.
   */
  async snapshot(
    sessionId: string,
    options: { offset?: number; snapshot?: string } = {},
  ): Promise<BrowserSnapshotReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const offset = options.offset ?? 0;
      if (offset > 0) {
        const captured = this.registeredSnapshot(slot, options.snapshot);
        return pageSnapshot(captured, { offset });
      }
      if (
        options.snapshot !== undefined &&
        slot.snapshot !== undefined &&
        slot.snapshot.snapshot !== options.snapshot
      ) {
        throw this.stale(slot, options.snapshot);
      }
      const captured = await this.capture(slot);
      return pageSnapshot(captured, { offset: 0 });
    });
  }

  /**
   * The visible text of the page's main content, with no tree and no refs (S58). A lookup is one
   * call; the text is paged by character offset with the same budget as a snapshot.
   */
  async read(sessionId: string, options: { offset?: number } = {}): Promise<BrowserReadReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const page = slot.page!;
      const extracted = (await page.evaluate(EXTRACT_TEXT_SCRIPT)) as {
        url: string;
        title: string;
        text: string;
      };
      slot.url = extracted.url;
      slot.title = extracted.title;
      return {
        url: extracted.url,
        title: extracted.title,
        ...pageText(normaliseText(extracted.text), { offset: options.offset }),
      };
    });
  }

  /**
   * Answers a name/role question from the registered snapshot, or captures one when the page moved
   * (S58). The answer is small; the model does not pay for a page it did not need.
   */
  async find(sessionId: string, query: SnapshotQuery): Promise<BrowserFindReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const captured =
        slot.snapshot &&
        slot.snapshot.revision === slot.revision &&
        slot.snapshot.url === slot.page!.url()
          ? slot.snapshot
          : await this.capture(slot);
      return findInSnapshot(captured, query);
    });
  }

  /** Goes back one history entry and returns the previous page state (S58). */
  async back(sessionId: string): Promise<BrowserBackReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const page = slot.page!;
      const response = await page.goBack({
        waitUntil: 'domcontentloaded',
        timeout: this.options.timeoutMs,
      });
      if (response) {
        slot.revision += 1;
        // A snapshot from the page we left can never be used: its refs are for another document.
        slot.snapshot = undefined;
      }
      slot.url = page.url();
      slot.title = await page.title();
      return { ...this.stateOf(slot), wentBack: response !== null };
    });
  }

  /**
   * Runs one to ten browser steps against refs from the registered snapshot (S59). The tool has
   * already refused a batch with more than one committing step, and has classified and judged that
   * step; the daemon just acts. Filling, selecting, checking and uploading change the form locally;
   * a click, an accepted dialog or Enter may commit. The answer is the change, never the whole page
   * again: new/removed/renamed elements, the focused element, and a full snapshot only after a
   * navigation or a diff too large to help.
   */
  async act(sessionId: string, request: BrowserActRequest): Promise<BrowserActReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const needsSnapshot = request.steps.some((step) => step.ref !== undefined);
      const captured = needsSnapshot
        ? this.registeredSnapshot(slot, request.snapshot)
        : slot.snapshot?.revision === slot.revision
          ? slot.snapshot
          : undefined;
      const page = slot.page!;
      const before = {
        url: page.url(),
        title: await page.title(),
        navigations: slot.navigations,
        revision: slot.revision,
      };
      const steps: BrowserStepResult[] = [];
      for (const step of request.steps) {
        if (slot.dialog && step.kind !== 'dialog') {
          // The page is blocked until the dialog is answered; the steps after it did not run.
          break;
        }
        const node =
          step.ref !== undefined ? this.nodeOf(captured, step.ref, request.snapshot) : undefined;
        const status = await this.runStep(slot, step, node);
        steps.push({
          kind: step.kind,
          ...(step.ref !== undefined && { ref: step.ref }),
          status,
        });
        // Let a click's navigation or a dialog event land before the next step looks at the page.
        await page.waitForTimeout(0).catch(() => undefined);
        if (slot.dialog && step.kind !== 'dialog') break;
      }

      if (
        !slot.dialog &&
        request.steps.some(
          (step) => browserStepCommits(step) || step.kind === 'click' || step.kind === 'press',
        )
      ) {
        // Resolves at once when the document has settled; otherwise waits for the navigation a
        // click or Enter started, up to the settle budget. It never sleeps on a settled page.
        await page
          .waitForLoadState('domcontentloaded', { timeout: request.settleMs ?? 300 })
          .catch(() => undefined);
      } else if (!slot.dialog && request.settleMs !== undefined) {
        await page.waitForTimeout(Math.min(request.settleMs, 100)).catch(() => undefined);
      }

      const grew = slot.navigations > before.navigations;
      const navigated = grew || page.url() !== before.url;

      const dialog = slot.dialog ? { type: slot.dialog.type, text: slot.dialog.text } : undefined;
      const revisionAfter = navigated ? before.revision + 1 : before.revision;
      if (navigated) {
        slot.revision = revisionAfter;
        // A new document: the old tree can never be used, so send the one body that replaces it.
        slot.snapshot = undefined;
        slot.url = page.url();
        slot.title = await page.title();
        const registered = await this.capture(slot);
        const focused = slot.dialog ? undefined : await this.focused(slot).catch(() => undefined);
        return {
          steps,
          added: [],
          removed: [],
          changed: [],
          revision: revisionAfter,
          ...(slot.url !== before.url && { url: slot.url }),
          ...(slot.title !== before.title && { title: slot.title }),
          ...(dialog && { dialog }),
          ...(focused && { focused }),
          snapshot: pageSnapshot(registered, { offset: 0 }),
        };
      }

      slot.url = page.url();
      slot.title = await page.title();
      const report: BrowserActReply = {
        steps,
        added: [],
        removed: [],
        changed: [],
        revision: revisionAfter,
        ...(slot.url !== before.url && { url: slot.url }),
        ...(slot.title !== before.title && { title: slot.title }),
        ...(dialog && { dialog }),
      };
      if (slot.dialog || !captured) {
        const focused = slot.dialog ? undefined : await this.focused(slot).catch(() => undefined);
        return { ...report, ...(focused && { focused }) };
      }

      const fresh = await this.readNodes(slot);
      const diff = mergeCapturedSnapshot(captured, fresh.nodes);
      if (diff.tooLarge) {
        // Too much changed to describe in a few lines: take a fresh snapshot, as after a navigation.
        const registered = await this.capture(slot);
        const focused = slot.dialog ? undefined : await this.focused(slot).catch(() => undefined);
        return {
          ...report,
          ...(focused && { focused }),
          snapshot: pageSnapshot(registered, { offset: 0 }),
        };
      }
      slot.snapshot = diff.captured;
      slot.url = fresh.url;
      slot.title = fresh.title;
      const focused = await this.focused(slot).catch(() => undefined);
      return {
        ...report,
        added: diff.added,
        removed: diff.removed,
        changed: diff.changed,
        ...(fresh.url !== before.url && { url: fresh.url }),
        ...(fresh.title !== before.title && { title: fresh.title }),
        ...(focused && { focused }),
      };
    });
  }

  /**
   * The element's own facts for the trust check (S59): role and label from the snapshot, then the
   * link target, the form it would submit, a cookie banner and a payment form, read from the DOM in
   * an isolated world. No page text is parsed and none is returned.
   */
  async inspectTarget(
    sessionId: string,
    request: BrowserInspectRequest,
  ): Promise<BrowserInspectReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const captured = this.registeredSnapshot(slot, request.snapshot);
      const node = this.nodeOf(captured, request.ref, request.snapshot);
      const page = slot.page!;
      const resolved = (await slot.cdp!.send('DOM.resolveNode', {
        backendNodeId: node.backendNodeId,
      })) as { object: { objectId: string } };
      const facts = (await slot.cdp!.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: TARGET_FACTS_SCRIPT,
        returnByValue: true,
      })) as { result: { value?: TargetFacts } };
      await slot.cdp!.send('Runtime.releaseObject', { objectId: resolved.object.objectId });
      const value = facts.result.value ?? {};
      return {
        url: page.url(),
        title: await page.title(),
        role: node.role,
        ...(node.name && { name: node.name }),
        ...(value.href && { href: value.href }),
        ...(value.form && { form: value.form }),
        cookieBanner: value.cookieBanner === true,
        payment: value.payment === true,
      };
    });
  }

  /**
   * What pixel input in the page would act on (#136): the element at a display point, or the focused
   * element when no point is given. The point is translated to the page viewport with Chromium's own
   * window and chrome offsets; a point outside that viewport answers `inPage: false`. The element is
   * read from the DOM's own properties, like `inspectTarget`, and never by parsing page text.
   */
  async inspectInput(sessionId: string, request: BrowserInputRequest): Promise<BrowserInputReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const page = slot.page!;
      const evaluated = (await slot.cdp!.send('Runtime.evaluate', {
        expression: 'document',
        returnByValue: false,
      })) as { result?: { objectId?: string } };
      const objectId = evaluated.result?.objectId;
      if (!objectId) return { inPage: true };
      try {
        const reply = (await slot.cdp!.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: INPUT_FACTS_SCRIPT,
          arguments: [
            { value: request.x ?? -1 },
            { value: request.y ?? -1 },
            { value: request.x === undefined },
          ],
          returnByValue: true,
        })) as { result: { value?: InputFacts } };
        const value = reply.result.value;
        if (!value?.inPage) return { inPage: false };
        return {
          inPage: true,
          target: {
            url: value.url ?? page.url(),
            title: value.title ?? (await page.title()),
            role: value.role || 'unknown',
            ...(value.name && { name: value.name }),
            ...(value.href && { href: value.href }),
            ...(value.form && { form: value.form }),
            cookieBanner: value.cookieBanner === true,
            payment: value.payment === true,
          },
        };
      } finally {
        await slot.cdp!.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
      }
    });
  }

  /** Runs one step; a missing or stale ref is a 409 that names the fix. */
  private async runStep(
    slot: SessionSlot,
    step: BrowserStep,
    node: BrowserSnapshotNode | undefined,
  ): Promise<string> {
    const page = slot.page!;
    switch (step.kind) {
      case 'type': {
        if (!node) throw this.missingRef(step.ref);
        await this.focusNode(slot, node);
        if (step.text === '') {
          await page.keyboard.press('Backspace');
          return `Cleared ${describeNode(node)}`;
        }
        await page.keyboard.type(step.text!);
        return `Typed ${step.text!.length} characters into ${describeNode(node)}`;
      }
      case 'select': {
        if (!node) throw this.missingRef(step.ref);
        const chosen = (await this.callOn(slot, node, SELECT_SCRIPT, [
          { name: 'option', value: step.option! },
        ])) as { value?: string } | undefined;
        if (!chosen?.value) {
          throw new SandboxHttpError(
            400,
            'invalid_request',
            `No option "${step.option}" in ${describeNode(node)}.`,
          );
        }
        return `Selected "${chosen.value}" in ${describeNode(node)}`;
      }
      case 'check': {
        if (!node) throw this.missingRef(step.ref);
        const wanted = step.checked ?? true;
        const state = (await this.callOn(slot, node, CHECK_SCRIPT, [
          { name: 'checked', value: wanted },
        ])) as { checked?: boolean } | undefined;
        return `${state?.checked ? 'Checked' : 'Unchecked'} ${describeNode(node)}`;
      }
      case 'upload': {
        if (!node) throw this.missingRef(step.ref);
        const file = uploadPath(step.path!);
        await slot.cdp!.send('DOM.setFileInputFiles', {
          files: [file],
          backendNodeId: node.backendNodeId,
        });
        return `Uploaded ${path.basename(file)} into ${describeNode(node)}`;
      }
      case 'press': {
        if (node) await this.focusNode(slot, node);
        await page.keyboard.press(step.key!);
        return node ? `Pressed ${step.key} in ${describeNode(node)}` : `Pressed ${step.key}`;
      }
      case 'click': {
        if (!node) throw this.missingRef(step.ref);
        await this.clickNode(slot, node);
        return `Clicked ${describeNode(node)}`;
      }
      case 'dialog': {
        const pending = slot.dialog;
        if (!pending) {
          throw new SandboxHttpError(400, 'invalid_request', 'No dialog is open.');
        }
        slot.dialog = undefined;
        try {
          if (step.accept) await pending.handle.accept(step.text);
          else await pending.handle.dismiss();
        } catch (error) {
          slot.dialog = pending;
          throw new SandboxHttpError(
            409,
            'stale',
            `The dialog closed before it was answered: ${
              error instanceof Error ? error.message : 'unknown error'
            }.`,
          );
        }
        return step.accept ? `Accepted the ${pending.type} dialog` : `Dismissed the dialog`;
      }
    }
  }

  /** Scrolls the element into view, then dispatches a real left click at its centre. */
  private async clickNode(slot: SessionSlot, node: BrowserSnapshotNode): Promise<void> {
    await this.callOn(slot, node, SCROLL_SCRIPT);
    const model = (await slot.cdp!.send('DOM.getBoxModel', {
      backendNodeId: node.backendNodeId,
    })) as { model?: { content: number[] } };
    const quad = model.model?.content;
    if (!quad || quad.length < 8) {
      throw new SandboxHttpError(400, 'invalid_request', `${describeNode(node)} is not visible.`);
    }
    const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
    const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
    await slot.cdp!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await slot.cdp!.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await slot.cdp!.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  /** Focuses a node (and selects a field's text) through its DOM object. */
  private async focusNode(slot: SessionSlot, node: BrowserSnapshotNode): Promise<void> {
    await this.callOn(slot, node, FOCUS_SCRIPT);
  }

  /** Calls a function on a node's DOM object and returns its JSON value. */
  private async callOn(
    slot: SessionSlot,
    node: BrowserSnapshotNode,
    functionDeclaration: string,
    args: { name: string; value: unknown }[] = [],
  ): Promise<unknown> {
    const resolved = (await slot.cdp!.send('DOM.resolveNode', {
      backendNodeId: node.backendNodeId,
    })) as { object: { objectId: string } };
    try {
      const reply = (await slot.cdp!.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration,
        arguments: args,
        returnByValue: true,
      })) as { result: { value?: unknown } };
      return reply.result.value;
    } finally {
      await slot
        .cdp!.send('Runtime.releaseObject', { objectId: resolved.object.objectId })
        .catch(() => undefined);
    }
  }

  /** The element with focus, when the registered snapshot knows it. */
  private async focused(
    slot: SessionSlot,
  ): Promise<{ ref?: string; role: string; name: string } | undefined> {
    const snapshot = slot.snapshot;
    if (!snapshot) return undefined;
    const evaluated = (await slot.cdp!.send('Runtime.evaluate', {
      expression: 'document.activeElement',
      returnByValue: false,
    })) as { result?: { objectId?: string; subtype?: string } };
    const objectId = evaluated.result?.objectId;
    if (!objectId || evaluated.result?.subtype === 'null') return undefined;
    let backendNodeId: number | undefined;
    try {
      const described = (await slot.cdp!.send('DOM.describeNode', { objectId })) as {
        node?: { backendNodeId?: number };
      };
      backendNodeId = described.node?.backendNodeId;
    } finally {
      await slot.cdp!.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
    const node = snapshot.nodes.find(
      (candidate) => backendNodeId !== undefined && candidate.backendNodeId === backendNodeId,
    );
    if (!node?.ref) return undefined;
    return { ref: node.ref, role: node.role, name: node.name ?? '' };
  }

  /** The node a ref names, or a stale refusal. */
  private nodeOf(
    captured: CapturedSnapshot | undefined,
    ref: string,
    snapshot?: string,
  ): BrowserSnapshotNode & { backendNodeId: number } {
    const node = captured?.nodes.find(
      (candidate) =>
        candidate.ref === ref && candidate.interactive && candidate.backendNodeId !== undefined,
    );
    if (!node || !captured) {
      throw new SandboxHttpError(
        409,
        'stale',
        `No ref ${ref} in snapshot ${snapshot ?? 'the current one'}; take a new snapshot.`,
      );
    }
    return node as BrowserSnapshotNode & { backendNodeId: number };
  }

  private missingRef(ref: string | undefined): SandboxHttpError {
    return new SandboxHttpError(
      409,
      'stale',
      `No ref ${ref ?? '(none)'} in the current snapshot; take a new snapshot.`,
    );
  }

  /**
   * Resolves a snapshot ref to the DOM node it meant. A ref from another snapshot, or one whose
   * page revision moved, is refused as stale rather than guessed.
   */
  async resolveRef(
    sessionId: string,
    request: { snapshot: string; revision: number; ref: string },
  ): Promise<{ backendNodeId: number; role: string; name?: string }> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const captured = slot.snapshot;
      if (
        !captured ||
        captured.snapshot !== request.snapshot ||
        captured.revision !== request.revision ||
        slot.revision !== request.revision
      ) {
        throw this.stale(slot, request.snapshot);
      }
      const node = captured.nodes.find(
        (candidate) =>
          candidate.ref === request.ref &&
          candidate.interactive &&
          candidate.backendNodeId !== undefined,
      );
      if (!node) {
        throw new SandboxHttpError(
          409,
          'stale',
          `No ref ${request.ref} in snapshot ${request.snapshot}; take a new snapshot.`,
        );
      }
      return {
        backendNodeId: node.backendNodeId!,
        role: node.role,
        ...(node.name && { name: node.name }),
      };
    });
  }

  /**
   * Captures the page viewport with the raw CDP session, scaled to fit 1280 px on the long side,
   * and hashes the bytes so a duplicate frame can be dropped before it costs any tokens.
   */
  async screenshot(sessionId: string, scale?: number): Promise<BrowserScreenshotReply> {
    const slot = this.sessionOf(sessionId);
    return this.run(slot, async () => {
      const viewport = slot.page!.viewportSize() ?? { width: 1920, height: 1080 };
      const longSide = Math.max(viewport.width, viewport.height);
      const applied = Math.min(scale ?? 1, DESKTOP_MAX_LONG_SIDE / longSide);
      const result = (await slot.cdp!.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        clip: {
          x: 0,
          y: 0,
          width: viewport.width,
          height: viewport.height,
          scale: applied,
        },
      })) as { data: string };
      const data = Buffer.from(result.data, 'base64');
      return {
        content: result.data,
        width: Math.max(1, Math.round(viewport.width * applied)),
        height: Math.max(1, Math.round(viewport.height * applied)),
        originalWidth: viewport.width,
        originalHeight: viewport.height,
        scale: applied,
        frameHash: createHash('sha256').update(data).digest('hex'),
      };
    });
  }

  /** Closes the session's context; true when it had one. */
  async close(sessionId: string): Promise<boolean> {
    const slot = this.sessions.get(sessionId);
    if (!slot) return false;
    await slot.queue.run(async () => {
      await this.kill(slot);
    });
    this.sessions.delete(sessionId);
    return true;
  }

  /** Closes every context; used on shutdown. */
  async stop(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((slot) => this.kill(slot)));
    this.sessions.clear();
  }

  /** The session slot, or a 404 for a session core never opened. */
  private sessionOf(sessionId: string): SessionSlot {
    const slot = this.sessions.get(sessionId);
    if (!slot) {
      throw new SandboxHttpError(
        404,
        'not_found',
        `No browser session ${sessionId}; open one first.`,
      );
    }
    return slot;
  }

  /** One serialized call with the deadline; `launch` starts a browser a timeout killed. */
  private run<T>(slot: SessionSlot, work: () => Promise<T>, launch = false): Promise<T> {
    return slot.queue.run(() => {
      // Bumped per call: a launch abandoned by an earlier call must not install its context over
      // this one, and it must not kill this call's context when it finally settles.
      const generation = ++slot.generation;
      return this.deadline(
        slot,
        generation,
        (async () => {
          if (slot.dead) await this.launch(slot, generation);
          if (launch) return undefined as T;
          return work();
        })(),
      );
    });
  }

  /** Starts Chromium for this session, or restarts it after a timeout killed it. */
  private async launch(slot: SessionSlot, generation: number): Promise<void> {
    fs.mkdirSync(slot.profileDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(slot.profileDir, 0o700);
    try {
      const context = await this.launcher(slot.profileDir, {
        executablePath: this.options.chromiumPath,
        headless: false,
        // Playwright's own default is 180 s; a call may never outlive its deadline.
        timeout: this.options.timeoutMs,
        viewport: { width: 1920, height: 1080 },
        acceptDownloads: true,
        downloadsPath: this.options.downloadsDir,
        // Playwright uses --remote-debugging-pipe for its own launch; no CDP TCP port exists.
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--force-renderer-accessibility',
        ],
        env: this.browserEnv(),
      });
      if (slot.generation !== generation) {
        // The call that asked for this left; never install a context over a newer call's.
        await context.close().catch(() => undefined);
        throw new SandboxHttpError(503, 'internal', 'The browser launch was abandoned.');
      }
      const page = context.pages()[0] ?? (await context.newPage());
      const cdp = await context.newCDPSession(page);
      // A dialog blocks the page. Keep it until `browser.dialog` answers it, so the action that
      // opened it can report it and the model can decide to accept or dismiss (S59).
      page.on('dialog', (dialog) => {
        slot.dialog = { type: dialog.type(), text: dialog.message(), handle: dialog };
      });
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) slot.navigations += 1;
      });
      slot.context = context;
      slot.page = page;
      slot.cdp = cdp;
      slot.dead = false;
      if (slot.url !== 'about:blank') {
        await page.goto(slot.url, {
          waitUntil: 'domcontentloaded',
          timeout: this.options.timeoutMs,
        });
        slot.title = await page.title();
      }
      this.options.log('info', 'The browser opened');
    } catch (error) {
      slot.dead = true;
      await this.kill(slot);
      throw new SandboxHttpError(
        503,
        'internal',
        `The browser could not start: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /**
   * Races one call against its deadline. On a miss it kills first (closing the context makes a
   * pending `goto` reject quickly), waits at most the settle cap for the abandoned call, then kills
   * again for anything a late launch installed. A launch that lands after the cap is closed by the
   * generation guard in `launch`, and one that lands here is closed by `work`'s completion handler.
   * The call is never repeated.
   */
  private async deadline<T>(slot: SessionSlot, generation: number, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const timeout = new SandboxHttpError(
      503,
      'internal',
      `The browser did not answer within ${this.options.timeoutMs} ms.`,
    );
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(timeout);
      }, this.options.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([work, expiry]);
    } catch (error) {
      if (!expired) throw error;
      await this.kill(slot);
      await Promise.race([
        work.catch(() => undefined),
        new Promise<void>((resolve) => {
          const settle = setTimeout(resolve, this.options.deadlineSettleMs ?? 5_000);
          settle.unref?.();
        }),
      ]);
      await this.kill(slot);
      // If the abandoned work settles even later, it must not leave its context behind. A newer
      // call has bumped the generation, and `launch` refuses to install over it.
      void work.then(
        () => (slot.generation === generation ? this.kill(slot) : undefined),
        () => undefined,
      );
      throw timeout;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Closes the context (when there is one) and marks the session for a fresh launch. */
  private async kill(slot: SessionSlot): Promise<void> {
    slot.dead = true;
    if (slot.dialog) {
      void slot.dialog.handle.dismiss().catch(() => undefined);
      slot.dialog = undefined;
    }
    const context = slot.context;
    slot.context = undefined;
    slot.page = undefined;
    slot.cdp = undefined;
    if (!context) return;
    await Promise.race([
      context.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      }),
    ]);
  }

  /** The browser's minimal environment; never all of sandboxd's, which carries the token path. */
  private browserEnv(): Record<string, string> {
    return {
      DISPLAY: this.options.display,
      HOME: this.homeDir,
      XDG_RUNTIME_DIR: this.runtimeDir,
      TMPDIR: '/tmp',
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      USER: 'sandboxd',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-session',
    };
  }

  /** What core sees after a call. */
  private stateOf(slot: SessionSlot): BrowserPageStateReply {
    return { url: slot.url, title: slot.title, revision: slot.revision };
  }

  /**
   * Captures the accessibility tree once, with viewport boxes from Chromium's DOM snapshot, assigns
   * refs to the interactive nodes and registers the result for paging and `find` (S58).
   */
  private async capture(slot: SessionSlot): Promise<CapturedSnapshot> {
    // A click that navigates can answer before the new document is ready; reading then fails with
    // "execution context was destroyed". Wait for the document, but not long: a settled page is a
    // no-op, and a page still loading past the short timeout is read as it is.
    await slot
      .page!.waitForLoadState('networkidle', {
        timeout: Math.min(5_000, this.options.timeoutMs),
      })
      .catch(() => undefined);
    const fresh = await this.readNodes(slot);
    const captured: CapturedSnapshot = {
      url: fresh.url,
      title: fresh.title,
      snapshot: `s${++slot.snapshotCount}`,
      revision: slot.revision,
      nodes: assignSnapshotRefs(fresh.nodes),
    };
    slot.snapshot = captured;
    slot.url = captured.url;
    slot.title = captured.title;
    return captured;
  }

  /** One fresh AX tree with viewport boxes, before it is registered or merged (S58, S59). */
  private async readNodes(
    slot: SessionSlot,
  ): Promise<{ url: string; title: string; nodes: BrowserSnapshotNode[] }> {
    const page = slot.page!;
    const [ax, dom] = await Promise.all([
      slot.cdp!.send('Accessibility.getFullAXTree') as unknown as Promise<{ nodes: AxNodeLike[] }>,
      (
        slot.cdp!.send('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
          includeDOMRects: false,
        }) as unknown as Promise<DomSnapshotLike>
      ).catch(() => undefined),
    ]);
    const viewport = page.viewportSize() ?? { width: 1920, height: 1080 };
    const boxes = new Map<number, SnapshotBox>();
    for (const document of dom?.documents ?? []) {
      const backendIds = document.nodes?.backendNodeId ?? [];
      const indexes = document.layout?.nodeIndex ?? [];
      const bounds = document.layout?.bounds ?? [];
      for (let index = 0; index < indexes.length; index++) {
        const backendNodeId = backendIds[indexes[index]!];
        const box = bounds[index];
        if (backendNodeId !== undefined && box) boxes.set(backendNodeId, box);
      }
    }
    const scrollY = dom?.documents?.[0]?.scrollOffsetY ?? 0;
    const nodes = nodesFromAxTree(ax.nodes, boxes, { ...viewport, scrollY });
    return { url: page.url(), title: await page.title(), nodes };
  }

  /** The registered snapshot a later page continues, or a stale refusal naming why. */
  private registeredSnapshot(slot: SessionSlot, requested?: string): CapturedSnapshot {
    const captured = slot.snapshot;
    if (
      !captured ||
      captured.revision !== slot.revision ||
      captured.url !== slot.page!.url() ||
      (requested !== undefined && requested !== captured.snapshot)
    ) {
      throw this.stale(slot, requested);
    }
    return captured;
  }

  /** A ref or offset against a page that moved: say which snapshot and revision are current. */
  private stale(slot: SessionSlot, requested?: string): SandboxHttpError {
    const current = slot.snapshot;
    const shown = current
      ? `snapshot ${current.snapshot} is from revision ${current.revision}, the page is at ` +
        `revision ${slot.revision}`
      : 'no snapshot is registered';
    return new SandboxHttpError(
      409,
      'stale',
      `${requested ? `Snapshot ${requested} is stale: ` : 'The page changed: '}${shown}; ` +
        'take a new snapshot.',
    );
  }
}

/** Chromium's DOM snapshot, cut down to the fields the viewport test reads. */
interface DomSnapshotLike {
  documents?: {
    scrollOffsetY?: number;
    nodes?: { backendNodeId?: number[] };
    layout?: { nodeIndex?: number[]; bounds?: SnapshotBox[] };
  }[];
}

/** What the target-fact script returns; only structural facts, never the page's text. */
interface TargetFacts {
  href?: string;
  form?: { method: string; action: string };
  cookieBanner?: boolean;
  payment?: boolean;
}

/** What the pixel-target script returns: the element's own role, label and action facts. */
interface InputFacts extends TargetFacts {
  inPage?: boolean;
  url?: string;
  title?: string;
  role?: string;
  name?: string;
}

/**
 * Reads an element's own facts for the classifier (S59): a link's absolute target, the form a click
 * or Enter would submit, whether it sits in a cookie banner, and whether it is a payment control.
 * It reads attributes and form properties; it never reads or returns the page's text.
 */
const TARGET_FACTS_SCRIPT = `function () {
  const el = this;
  const tag = String(el.tagName || '').toLowerCase();
  const type = String(el.type || '').toLowerCase();
  const form = el.form || null;
  const submits =
    (tag === 'button' && (type === '' || type === 'submit')) ||
    (tag === 'input' && (type === 'submit' || type === 'image')) ||
    (tag !== 'a' && tag !== 'button' && form !== null);
  let formInfo;
  if (form && submits) {
    formInfo = {
      method: String(form.method || 'get').toLowerCase(),
      action: String(form.action || location.href),
    };
  }
  const href = tag === 'a' && el.href ? String(el.href) : undefined;
  const banner = Boolean(el.closest(
    '[id*="cookie" i], [class*="cookie" i], [aria-label*="cookie" i], ' +
    '[id*="consent" i], [class*="consent" i], [aria-label*="consent" i]'
  ));
  const paymentWord = /(^|[\\s_-])(card|cvc|cvv|credit|debit|iban|payment|checkout|billing|paypal)([\\s_-]|$)/i;
  let payment = Boolean(el.closest('[data-payment], [autocomplete^="cc-" i]'));
  if (!payment && form) {
    payment = Array.from(form.querySelectorAll('input, select, textarea')).some((field) => {
      const autocomplete = String(field.getAttribute('autocomplete') || '');
      return /^cc-/i.test(autocomplete) || paymentWord.test(field.name || '') ||
        paymentWord.test(field.id || '');
    });
  }
  return { href, form: formInfo, cookieBanner: banner, payment };
}`;

/**
 * Reads the element at a display point, or the focused element, for `computer.act` (#136). The
 * window's screen origin and chrome height turn display pixels into viewport client coordinates;
 * `elementFromPoint` then names the element the pixel would hit. It walks up to the control that
 * carries the action (a span inside a button is the button), and reads the element's own role,
 * label, link and form facts. It never reads the page's text.
 */
const INPUT_FACTS_SCRIPT = `function (displayX, displayY, focused) {
  const chromeTop = Math.max(0, (window.outerHeight || 0) - (window.innerHeight || 0));
  const clientX = displayX - (window.screenX || 0);
  const clientY = displayY - (window.screenY || 0) - chromeTop;
  const inside =
    focused ||
    (clientX >= 0 && clientY >= 0 && clientX < window.innerWidth && clientY < window.innerHeight);
  if (!inside) return { inPage: false };
  let el = focused ? document.activeElement : document.elementFromPoint(clientX, clientY);
  if (!el) return { inPage: true, url: location.href, title: document.title };
  const control = el.closest && el.closest(
    'a, button, summary, label, input, select, textarea, [role="button"], [role="link"], ' +
    '[role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [onclick]'
  );
  if (control) el = control;
  const tag = String(el.tagName || '').toLowerCase();
  const type = String(el.type || '').toLowerCase();
  const role =
    el.getAttribute('role') ||
    (tag === 'a' ? 'link'
      : tag === 'button' || tag === 'summary' ? 'button'
      : tag === 'select' ? 'combobox'
      : tag === 'textarea' ? 'textbox'
      : tag === 'input'
        ? (type === 'checkbox' ? 'checkbox'
          : type === 'radio' ? 'radio'
          : ['submit', 'button', 'image', 'reset'].includes(type) ? 'button'
          : 'textbox')
      : tag);
  const label = String(
    el.getAttribute('aria-label') ||
    el.getAttribute('alt') ||
    el.getAttribute('title') ||
    (tag === 'input' ? el.value : '') ||
    el.innerText ||
    el.textContent ||
    ''
  ).replace(/\\s+/g, ' ').trim().slice(0, 200);
  const form = el.form || null;
  const submits =
    (tag === 'button' && (type === '' || type === 'submit')) ||
    (tag === 'input' && (type === 'submit' || type === 'image')) ||
    (tag !== 'a' && tag !== 'button' && form !== null);
  const formInfo = form && submits
    ? { method: String(form.method || 'get').toLowerCase(), action: String(form.action || location.href) }
    : undefined;
  const href = tag === 'a' && el.href ? String(el.href) : undefined;
  const banner = Boolean(el.closest(
    '[id*="cookie" i], [class*="cookie" i], [aria-label*="cookie" i], ' +
    '[id*="consent" i], [class*="consent" i], [aria-label*="consent" i]'
  ));
  const paymentWord = /(^|[\\s_-])(card|cvc|cvv|credit|debit|iban|payment|checkout|billing|paypal)([\\s_-]|$)/i;
  let payment = Boolean(el.closest('[data-payment], [autocomplete^="cc-" i]'));
  if (!payment && form) {
    payment = Array.from(form.querySelectorAll('input, select, textarea')).some((field) => {
      const autocomplete = String(field.getAttribute('autocomplete') || '');
      return /^cc-/i.test(autocomplete) || paymentWord.test(field.name || '') ||
        paymentWord.test(field.id || '');
    });
  }
  return {
    inPage: true,
    url: location.href,
    title: document.title,
    role,
    name: label || undefined,
    href,
    form: formInfo,
    cookieBanner: banner,
    payment,
  };
}`;

/** Scrolls an element to the middle of the viewport before its box is measured. */
const SCROLL_SCRIPT = `function () {
  this.scrollIntoView({ block: 'center', inline: 'center' });
}`;

/** Focuses a field and selects its contents, so `type` replaces rather than appends. */
const FOCUS_SCRIPT = `function () {
  this.scrollIntoView({ block: 'center', inline: 'center' });
  this.focus();
  if (typeof this.select === 'function') this.select();
  else if (this.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(this);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
}`;

/** Sets a select's value by option value or visible label and fires the events a user would. */
const SELECT_SCRIPT = `function (option) {
  const wanted = String(option);
  const options = Array.from(this.options || []);
  const match = options.find((entry) => entry.value === wanted) ||
    options.find((entry) => String(entry.label || entry.textContent || '').trim() === wanted);
  if (!match) return { value: '' };
  this.value = match.value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { value: String(match.label || match.value || '').trim() };
}`;

/** Checks or unchecks a box, firing the events a user's click would. */
const CHECK_SCRIPT = `function (checked) {
  const wanted = Boolean(checked);
  if (Boolean(this.checked) !== wanted) this.click();
  return { checked: Boolean(this.checked) };
}`;

/** A node as a short line: `button "Place order"`. */
function describeNode(node: BrowserSnapshotNode): string {
  const role = node.role === 'StaticText' ? 'text' : node.role;
  const name = node.name ? ` "${node.name.slice(0, 120)}"` : '';
  return `${role}${name}`;
}

/** The absolute path of an upload, confined to the folders Chromium may read. */
function uploadPath(given: string): string {
  const absolute = path.isAbsolute(given) ? given : `/workspace/${given}`;
  let resolved: string;
  try {
    resolved = fs.realpathSync(absolute);
  } catch {
    throw new SandboxHttpError(404, 'not_found', `No file at ${given}.`);
  }
  const allowed = ['/workspace', '/handoff'].some(
    (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`),
  );
  if (!allowed) {
    throw new SandboxHttpError(403, 'outside_root', `"${given}" is outside the sandbox's folders.`);
  }
  if (!fs.statSync(resolved).isFile()) {
    throw new SandboxHttpError(400, 'invalid_request', `"${given}" is not a file.`);
  }
  return resolved;
}

/** The page script `read` runs: visible text of the main content, or of the body as a fallback. */
const EXTRACT_TEXT_SCRIPT = `(() => {
  const main =
    document.querySelector('main, [role="main"], article') ?? document.body ?? document.documentElement;
  return {
    url: location.href,
    title: document.title,
    text: main && typeof main.innerText === 'string' ? main.innerText : '',
  };
})()`;

/** Keeps paragraphs but removes the padding a browser puts around block text. */
function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
