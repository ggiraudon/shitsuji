import { describe, expect, it } from 'vitest';
import { ComputerActTool } from '../../src/application/desktop/ComputerActTool.js';
import type { ActionRequest } from '../../src/application/trust/ActionRequest.js';
import type { TrustPolicy } from '../../src/application/trust/TrustPolicy.js';
import type {
  BrowserCapability,
  BrowserInputTarget,
  BrowserSession,
  BrowserTargetInfo,
  DesktopCapability,
  DesktopWindow,
  SandboxFiles,
} from '../../src/ports/SandboxDriver.js';
import type { ToolContext, TrustDecision } from '../../src/ports/Tool.js';

const image = {
  mediaType: 'image/png' as const,
  data: new Uint8Array([1, 2, 3]),
  width: 1280,
  height: 800,
  originalWidth: 1440,
  originalHeight: 900,
  scale: 1280 / 1440,
};

const WINDOW: DesktopWindow = {
  id: '0x1',
  title: 'Checkout — Chromium',
  x: 0,
  y: 0,
  width: 1440,
  height: 900,
  desktop: 0,
  app: 'chromium',
};

const target = (overrides: Partial<BrowserTargetInfo> = {}): BrowserTargetInfo => ({
  url: 'https://shop.example/checkout',
  title: 'Checkout',
  role: 'button',
  name: 'Place order',
  form: { method: 'post', action: 'https://shop.example/order' },
  cookieBanner: false,
  payment: false,
  ...overrides,
});

class FakeTrust implements TrustPolicy {
  readonly requests: ActionRequest[] = [];
  constructor(
    private readonly answer: TrustDecision = {
      verdict: 'allow',
      basis: { kind: 'policy' },
    },
  ) {}

  async decide(request: ActionRequest): Promise<TrustDecision> {
    this.requests.push(request);
    return this.answer;
  }
}

interface SetupOptions {
  windows?: DesktopWindow[];
  activeWindow?: DesktopWindow;
  input?: BrowserInputTarget | Error;
  trust?: FakeTrust;
  browser?: boolean;
}

const setup = (options: SetupOptions = {}) => {
  const writes: { ref: string; bytes: Uint8Array }[] = [];
  const files = {
    resolve: async (ref: string) => `/workspace/${ref}`,
    writeBytes: async (absolute: string, bytes: Uint8Array) => {
      writes.push({ ref: absolute, bytes });
    },
  } as unknown as SandboxFiles;
  const actions: unknown[] = [];
  const inspected: unknown[] = [];
  const desktop = {
    accessibility: false,
    screenshots: true,
    state: async () => ({ display: ':0', width: 1440, height: 900 }),
    screenshot: async () => image,
    windows: async () => options.windows ?? [],
    ...(options.activeWindow && { activeWindow: async () => options.activeWindow }),
    act: async (action: unknown) => {
      actions.push(action);
    },
    ocr: async () => ({ text: 'S53-MARKER' }),
    readClipboard: async () => '',
    writeClipboard: async () => undefined,
  } as unknown as DesktopCapability;
  const input = options.input ?? { inPage: true, target: target() };
  const inspectInput = async (first: unknown, second?: unknown) => {
    inspected.push(second ?? first);
    if (input instanceof Error) throw input;
    return input;
  };
  const session = { inspectInput } as unknown as BrowserSession;
  const browser = {
    cdp: true,
    open: async () => session,
    inspectInput,
  } as BrowserCapability;
  const ctx = {
    turnId: 't1',
    sessionId: 's1',
    signal: new AbortController().signal,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    events: { publish() {}, subscribe() {}, subscribePattern() {} },
    writeFenced: async <T>(fn: () => Promise<T>) => fn(),
  } as unknown as ToolContext;
  const tool = new ComputerActTool(files, desktop, () => false, {
    ...(options.browser === false ? {} : { browser }),
    ...(options.trust && { trust: options.trust }),
  });
  return { tool, writes, actions, inspected, ctx };
};

describe('computer.act in a Chromium window (#136)', () => {
  it('asks before a pixel click on a Place order button, like browser.click', async () => {
    const trust = new FakeTrust({
      verdict: 'ask',
      basis: { kind: 'none' },
      reason: 'computer.act needs the owner’s approval.',
    });
    const { tool, actions, inspected, ctx } = setup({
      windows: [WINDOW],
      trust,
    });

    const output = await tool.run({ action: 'click', x: 500, y: 300 }, ctx);

    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('external');
    expect(trust.requests[0]!.arguments.target).toBe(
      'button "Place order", submits POST to shop.example/order',
    );
    expect(inspected).toEqual([{ x: 563, y: 338 }]);
    // The card was not approved, so the pixel click never reached the desktop.
    expect(actions).toEqual([]);
    expect(output.isError).toBe(true);
    expect(output.content).toContain('did not run');
  });

  it('classifies a payment control as payment, not external', async () => {
    const trust = new FakeTrust({
      verdict: 'allow',
      basis: { kind: 'owner' },
    });
    const { tool, ctx } = setup({
      windows: [WINDOW],
      input: { inPage: true, target: target({ name: 'Pay now', payment: true }) },
      trust,
    });

    await tool.run({ action: 'click', x: 500, y: 300 }, ctx);

    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('payment');
    expect(trust.requests[0]!.arguments.target).toContain('in a payment form');
  });

  it('does not ask for a search button on a GET form', async () => {
    const trust = new FakeTrust();
    const { tool, actions, ctx } = setup({
      windows: [WINDOW],
      input: {
        inPage: true,
        target: target({
          name: 'Search',
          form: { method: 'get', action: 'https://shop.example/search' },
        }),
      },
      trust,
    });

    const output = await tool.run({ action: 'click', x: 500, y: 300 }, ctx);

    expect(trust.requests).toHaveLength(0);
    expect(actions).toEqual([{ kind: 'click', x: 563, y: 338 }]);
    expect(output.isError).toBeUndefined();
  });

  it('does not ask for a same-site GET link', async () => {
    const trust = new FakeTrust();
    const { tool, actions, ctx } = setup({
      windows: [WINDOW],
      input: {
        inPage: true,
        target: target({
          role: 'link',
          name: 'Opening hours',
          href: 'https://shop.example/hours',
          form: undefined,
        }),
      },
      trust,
    });

    await tool.run({ action: 'double_click', x: 500, y: 300 }, ctx);

    expect(trust.requests).toHaveLength(0);
    expect(actions).toEqual([{ kind: 'double_click', x: 563, y: 338 }]);
  });

  it('keeps a click in a non-browser app unchanged', async () => {
    const trust = new FakeTrust();
    const { tool, actions, inspected, ctx } = setup({
      windows: [{ ...WINDOW, app: 'soffice', title: 'Budget — LibreOffice Calc' }],
      trust,
    });

    const output = await tool.run({ action: 'click', x: 500, y: 300 }, ctx);

    expect(inspected).toEqual([]);
    expect(trust.requests).toHaveLength(0);
    expect(actions).toEqual([{ kind: 'click', x: 563, y: 338 }]);
    expect(output.isError).toBeUndefined();
  });

  it('asks when Chromium is under the point but the target cannot be determined', async () => {
    const trust = new FakeTrust({
      verdict: 'ask',
      basis: { kind: 'none' },
      reason: 'computer.act needs the owner’s approval.',
    });
    const { tool, actions, ctx } = setup({
      windows: [WINDOW],
      input: { inPage: false },
      trust,
    });

    const output = await tool.run({ action: 'click', x: 500, y: 300 }, ctx);

    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('external');
    expect(trust.requests[0]!.arguments.target).toContain('could not be determined');
    expect(actions).toEqual([]);
    expect(output.isError).toBe(true);
  });

  it('classifies Enter in the focused Chromium window instead of allowing it locally', async () => {
    const trust = new FakeTrust({
      verdict: 'ask',
      basis: { kind: 'none' },
      reason: 'computer.act needs the owner’s approval.',
    });
    const { tool, actions, inspected, ctx } = setup({
      windows: [WINDOW],
      activeWindow: WINDOW,
      trust,
    });

    const output = await tool.run({ action: 'key', key: 'Return' }, ctx);

    expect(inspected).toEqual([{}]);
    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('external');
    expect(actions).toEqual([]);
    expect(output.isError).toBe(true);
  });

  it('judges a type with a newline as the Enter it becomes', async () => {
    const trust = new FakeTrust({
      verdict: 'ask',
      basis: { kind: 'none' },
      reason: 'computer.act needs the owner’s approval.',
    });
    const { tool, actions, ctx } = setup({ windows: [WINDOW], activeWindow: WINDOW, trust });

    const output = await tool.run({ action: 'type', text: 'hello\n' }, ctx);

    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('external');
    expect(actions).toEqual([]);
    expect(output.isError).toBe(true);
  });

  it('keeps a type without a newline local', async () => {
    const trust = new FakeTrust({ verdict: 'allow', basis: { kind: 'owner' } });
    const { tool, actions, ctx } = setup({ windows: [WINDOW], activeWindow: WINDOW, trust });

    const output = await tool.run({ action: 'type', text: 'hello' }, ctx);

    expect(trust.requests).toHaveLength(0);
    expect(actions).toEqual([{ kind: 'type', text: 'hello' }]);
    expect(output.isError).toBeUndefined();
  });
});
