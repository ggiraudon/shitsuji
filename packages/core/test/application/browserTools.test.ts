import { describe, expect, it } from 'vitest';
import {
  BrowserBackTool,
  BrowserFindTool,
  BrowserNavigateTool,
  BrowserOpenTool,
  BrowserReadTool,
  BrowserScreenshotTool,
  BrowserSnapshotTool,
  browserTools,
} from '../../src/application/browser/BrowserTools.js';
import type {
  BrowserActOptions,
  BrowserBackState,
  BrowserCapability,
  BrowserFindQuery,
  BrowserFindResult,
  BrowserImage,
  BrowserInputTarget,
  BrowserPageChange,
  BrowserPageSnapshot,
  BrowserPageState,
  BrowserPageText,
  BrowserSession,
  BrowserStep,
  BrowserTargetInfo,
  BrowserTargetRequest,
  SandboxFiles,
} from '../../src/ports/SandboxDriver.js';
import { effectOf, type ToolContext } from '../../src/ports/Tool.js';

const ctx = {
  turnId: 'turn-1',
  sessionId: 'session-1',
  signal: new AbortController().signal,
  log: { info() {}, warn() {}, error() {}, debug() {} },
  events: { publish() {}, subscribe() {}, subscribePattern() {} },
  writeFenced: async <T>(fn: () => Promise<T>) => fn(),
} as unknown as ToolContext;

const STATE: BrowserPageState = { url: 'https://example.com/', title: 'Example', revision: 3 };

const snapshot = (overrides: Partial<BrowserPageSnapshot> = {}): BrowserPageSnapshot => ({
  ...STATE,
  snapshot: 's12',
  lines: ['- link "Hours" @e1', '- text "Opening hours: 9 to 17."'],
  total: 40,
  interactive: 1,
  offset: 0,
  nextOffset: 2,
  truncated: true,
  ...overrides,
});

const pageText = (overrides: Partial<BrowserPageText> = {}): BrowserPageText => ({
  url: STATE.url,
  title: STATE.title,
  text: 'Opening hours: 9 to 17.\n\nClosed on Sunday.',
  total: 44,
  offset: 0,
  truncated: false,
  ...overrides,
});

const findResult = (overrides: Partial<BrowserFindResult> = {}): BrowserFindResult => ({
  ...STATE,
  snapshot: 's12',
  lines: ['- link "Hours" @e1'],
  total: 1,
  truncated: false,
  ...overrides,
});

/** One fake browser session that records every call; methods no test needs throw. */
class FakeSession implements BrowserSession {
  readonly calls: { name: string; args?: unknown }[] = [];
  snapshotResult: BrowserPageSnapshot = snapshot();
  readResult: BrowserPageText = pageText();
  findResult: BrowserFindResult = findResult();
  backResult: BrowserBackState = { ...STATE, wentBack: true };
  screenshotResult: BrowserImage = {
    mediaType: 'image/png',
    data: new Uint8Array([1, 2, 3]),
    width: 1280,
    height: 720,
    originalWidth: 1920,
    originalHeight: 1080,
    scale: 2 / 3,
    frameHash: 'a'.repeat(64),
  };
  targetResult: BrowserTargetInfo = {
    url: 'https://example.com/search',
    title: 'Example',
    role: 'button',
    name: 'Search',
    form: { method: 'get', action: 'https://example.com/search' },
    cookieBanner: false,
    payment: false,
  };

  async act(steps: readonly BrowserStep[], opts: BrowserActOptions = {}) {
    this.calls.push({ name: 'act', args: { steps, ...opts } });
    return {
      revision: 3,
      steps: steps.map((step) => ({
        kind: step.kind,
        ...(step.ref && { ref: step.ref }),
        status: `Ran ${step.kind}`,
      })),
      added: [],
      removed: [],
      changed: [],
    } satisfies BrowserPageChange;
  }

  async inspectTarget(request: BrowserTargetRequest) {
    this.calls.push({ name: 'inspectTarget', args: request });
    return this.targetResult;
  }

  async inspectInput(): Promise<BrowserInputTarget> {
    throw new Error('not used');
  }

  async navigate(url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' }) {
    this.calls.push({ name: 'navigate', args: { url, ...opts } });
    return { ...STATE, url, revision: 4 };
  }

  async snapshot(opts: { offset?: number; snapshot?: string } = {}) {
    this.calls.push({ name: 'snapshot', args: opts });
    return this.snapshotResult;
  }

  async read(opts: { offset?: number } = {}) {
    this.calls.push({ name: 'read', args: opts });
    return this.readResult;
  }

  async find(query: BrowserFindQuery) {
    this.calls.push({ name: 'find', args: query });
    return this.findResult;
  }

  async back() {
    this.calls.push({ name: 'back' });
    return this.backResult;
  }

  async screenshot(opts: { scale?: number } = {}) {
    this.calls.push({ name: 'screenshot', args: opts });
    return this.screenshotResult;
  }

  async close() {
    this.calls.push({ name: 'close' });
  }
}

const fakeBrowser = (session: FakeSession): BrowserCapability => ({
  cdp: true,
  open: async () => session,
});

const fakeFiles = (): { files: SandboxFiles; written: { path: string; bytes: Uint8Array }[] } => {
  const written: { path: string; bytes: Uint8Array }[] = [];
  const files: SandboxFiles = {
    resolve: async (path) => `/workspace/${path}`,
    resolveRead: async (path) => `/workspace/${path}`,
    display: (absolute) => absolute.replace('/workspace/', ''),
    read: async () => '',
    readBytes: async () => new Uint8Array(),
    writeBytes: async (absolute, content) => {
      written.push({ path: absolute, bytes: content });
    },
    stat: async () => undefined,
    write: async () => undefined,
    mkdir: async () => undefined,
    list: async () => [],
  };
  return { files, written };
};

describe('browser reading tools (F09, S58)', () => {
  it('offers the reading tools as untrusted read-only output and the acting tools as local writes', () => {
    const { files } = fakeFiles();
    const tools = browserTools(fakeBrowser(new FakeSession()), files);
    expect(tools.map((tool) => tool.name)).toEqual([
      'browser.open',
      'browser.navigate',
      'browser.snapshot',
      'browser.read',
      'browser.find',
      'browser.screenshot',
      'browser.back',
      'browser.type',
      'browser.click',
      'browser.press',
      'browser.select',
      'browser.check',
      'browser.upload',
      'browser.dialog',
      'browser.act',
    ]);
    for (const tool of tools) {
      expect(tool.target).toBe('desktop');
      expect(tool.untrustedOutput).toBe(true);
    }
    for (const name of [
      'browser.open',
      'browser.navigate',
      'browser.snapshot',
      'browser.read',
      'browser.find',
      'browser.screenshot',
      'browser.back',
    ]) {
      expect(
        effectOf(
          tools.find((tool) => tool.name === name)!,
          {},
        ),
      ).toBe('read');
    }
    for (const name of [
      'browser.type',
      'browser.click',
      'browser.press',
      'browser.select',
      'browser.check',
      'browser.upload',
      'browser.dialog',
      'browser.act',
    ]) {
      expect(
        effectOf(
          tools.find((tool) => tool.name === name)!,
          {},
        ),
      ).toBe('write_local');
    }
  });

  it('formats a snapshot page with its header, lines and next offset', async () => {
    const session = new FakeSession();
    const tool = new BrowserSnapshotTool(fakeBrowser(session));
    const output = await tool.run({ offset: 0 }, ctx);
    expect(output.content).toContain('URL: https://example.com/');
    expect(output.content).toContain(
      'snapshot s12 — 1 interactive element, showing lines 1–2 of 40',
    );
    expect(output.content).toContain('- link "Hours" @e1');
    expect(output.content).toContain('More: browser.snapshot({ offset: 2, snapshot: "s12" })');
    expect(output.observation).toEqual({
      target: 'browser:session-1',
      label: 'snapshot s12 of Example',
    });
    expect(output.data).toMatchObject({ snapshot: 's12', nextOffset: 2, truncated: true });
    expect(session.calls[0]).toEqual({ name: 'snapshot', args: { offset: 0 } });
  });

  it('passes a page offset and snapshot id back to the session', async () => {
    const session = new FakeSession();
    session.snapshotResult = snapshot({
      offset: 2,
      nextOffset: undefined,
      truncated: false,
      lines: ['- text "More"'],
    });
    const tool = new BrowserSnapshotTool(fakeBrowser(session));
    const output = await tool.run({ offset: 2, snapshot: 's12' }, ctx);
    expect(session.calls[0]).toEqual({ name: 'snapshot', args: { offset: 2, snapshot: 's12' } });
    expect(output.content).not.toContain('More: browser.snapshot');
  });

  it('reads text without asking for a tree', async () => {
    const session = new FakeSession();
    session.snapshot = async () => {
      throw new Error('read must not take a snapshot');
    };
    const tool = new BrowserReadTool(fakeBrowser(session));
    const output = await tool.run({}, ctx);
    expect(output.content).toContain('Opening hours: 9 to 17.');
    expect(output.content).toContain('URL: https://example.com/');
    expect(output.observation).toEqual({
      target: 'browser:session-1',
      label: 'page text of Example',
    });
    expect(session.calls.map((call) => call.name)).toEqual(['read']);
  });

  it('pages text with the reported character offset', async () => {
    const session = new FakeSession();
    session.readResult = pageText({
      offset: 10,
      nextOffset: 20,
      truncated: true,
      text: 'next page',
    });
    const tool = new BrowserReadTool(fakeBrowser(session));
    const output = await tool.run({ offset: 10 }, ctx);
    expect(session.calls[0]).toEqual({ name: 'read', args: { offset: 10 } });
    expect(output.content).toContain('More text: browser.read({ offset: 20 })');
  });

  it('answers find with the name, role and exact flag it was given', async () => {
    const session = new FakeSession();
    const tool = new BrowserFindTool(fakeBrowser(session));
    const output = await tool.run({ name: 'Hours', role: 'link', exact: true }, ctx);
    expect(session.calls[0]).toEqual({
      name: 'find',
      args: { name: 'Hours', role: 'link', exact: true },
    });
    expect(output.content).toContain('Matches for name "Hours" and role "link" and exact');
    expect(output.content).toContain('- link "Hours" @e1');
    expect(output.observation).toEqual({
      target: 'browser:session-1',
      label: 'find name "Hours" and role "link" and exact on Example (snapshot s12)',
    });
  });

  it('navigates and marks the page as the latest observation', async () => {
    const session = new FakeSession();
    const tool = new BrowserNavigateTool(fakeBrowser(session));
    const output = await tool.run({ url: 'https://example.com/hours' }, ctx);
    expect(output.content).toContain('Navigated to https://example.com/hours');
    expect(output.content).toContain('Read it with browser.read');
    expect(output.observation).toEqual({
      target: 'browser:session-1',
      label: 'page Example at revision 4',
    });
  });

  it('goes back, and leaves the observation alone when there is no history', async () => {
    const session = new FakeSession();
    const tool = new BrowserBackTool(fakeBrowser(session));
    const back = await tool.run({}, ctx);
    expect(back.content).toContain('Went back to https://example.com/');
    expect(back.observation).toMatchObject({ target: 'browser:session-1' });
    expect(back.data).toMatchObject({ wentBack: true });

    session.backResult = { ...STATE, wentBack: false };
    const stayed = await tool.run({}, ctx);
    expect(stayed.content).toContain('no earlier page');
    expect(stayed.observation).toBeUndefined();
  });

  it('saves a screenshot and returns it as an image with a frame hash', async () => {
    const session = new FakeSession();
    const { files, written } = fakeFiles();
    const tool = new BrowserScreenshotTool(fakeBrowser(session), files);
    const output = await tool.run({ scale: 0.5 }, ctx);
    expect(session.calls[0]).toEqual({ name: 'screenshot', args: { scale: 0.5 } });
    expect(written).toHaveLength(1);
    expect(written[0]!.path).toBe('/workspace/sessions/session-1/images/browser-turn-1-1.png');
    expect(written[0]!.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(output.images).toEqual([
      {
        mediaType: 'image/png',
        ref: 'sessions/session-1/images/browser-turn-1-1.png',
        name: 'browser-turn-1-1.png',
      },
    ]);
    expect(output.content).toContain('Screenshot 1280x720 px');
    expect(output.observation).toMatchObject({ target: 'browser:session-1' });
  });

  it('turns a stale snapshot into a two-line error with a remedy', async () => {
    const session = new FakeSession();
    session.snapshot = async () => {
      throw new Error('Snapshot s1 is stale: the page is at revision 4; take a new snapshot.');
    };
    const tool = new BrowserSnapshotTool(fakeBrowser(session));
    const output = await tool.run({ offset: 2, snapshot: 's1' }, ctx);
    expect(output.isError).toBe(true);
    expect(output.content).toContain('The page snapshot could not be read');
    expect(output.content).toContain('Remedy: take a new snapshot');
  });

  it('opens the browser idempotently', async () => {
    const session = new FakeSession();
    const tool = new BrowserOpenTool(fakeBrowser(session));
    const output = await tool.run({}, ctx);
    expect(output.content).toContain('The browser is open');
    expect(output.observation).toBeUndefined();
  });
});
