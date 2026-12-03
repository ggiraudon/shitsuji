import { describe, expect, it } from 'vitest';
import { BrowserActions } from '../../src/application/browser/BrowserActions.js';
import { BrowserStepBarrier } from '../../src/application/browser/BrowserStepBarrier.js';
import type { ActionRequest } from '../../src/application/trust/ActionRequest.js';
import type { TrustPolicy } from '../../src/application/trust/TrustPolicy.js';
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
} from '../../src/ports/SandboxDriver.js';
import type { ToolContext, TrustDecision } from '../../src/ports/Tool.js';

const ctx = {
  turnId: 'turn-1',
  sessionId: 'session-1',
  signal: new AbortController().signal,
  log: { info() {}, warn() {}, error() {}, debug() {} },
  events: { publish() {}, subscribe() {}, subscribePattern() {} },
  writeFenced: async <T>(fn: () => Promise<T>) => fn(),
} as unknown as ToolContext;

const STATE: BrowserPageState = {
  url: 'https://shop.example/checkout',
  title: 'Checkout',
  revision: 1,
};

const change = (overrides: Partial<BrowserPageChange> = {}): BrowserPageChange => ({
  revision: 1,
  steps: [],
  added: [],
  removed: [],
  changed: [],
  ...overrides,
});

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

class FakeSession implements BrowserSession {
  readonly calls: { name: string; steps?: readonly BrowserStep[]; opts?: BrowserActOptions }[] = [];
  changes: BrowserPageChange[] = [];
  target: BrowserTargetInfo | Error = target();
  /** Runs after each act, so a test can flip the owner mode between steps. */
  afterAct?: (index: number) => void;

  async act(steps: readonly BrowserStep[], opts: BrowserActOptions = {}) {
    this.calls.push({ name: 'act', steps, opts });
    const next = this.changes.shift() ?? change();
    this.afterAct?.(this.calls.length);
    return {
      ...next,
      steps: steps.map((step) => ({
        kind: step.kind,
        ...(step.ref && { ref: step.ref }),
        status: `Ran ${step.kind}`,
      })),
    } satisfies BrowserPageChange;
  }

  async inspectTarget(_request: BrowserTargetRequest) {
    this.calls.push({ name: 'inspectTarget' });
    if (this.target instanceof Error) throw this.target;
    return this.target;
  }

  async inspectInput(): Promise<BrowserInputTarget> {
    throw new Error('not used');
  }

  async navigate(): Promise<BrowserPageState> {
    throw new Error('not used');
  }
  async snapshot(): Promise<BrowserPageSnapshot> {
    throw new Error('not used');
  }
  async read(): Promise<BrowserPageText> {
    throw new Error('not used');
  }
  async find(_query: BrowserFindQuery): Promise<BrowserFindResult> {
    throw new Error('not used');
  }
  async back(): Promise<BrowserBackState> {
    throw new Error('not used');
  }
  async screenshot(): Promise<BrowserImage> {
    throw new Error('not used');
  }
  async close(): Promise<void> {
    throw new Error('not used');
  }
}

class FakeTrust implements TrustPolicy {
  readonly requests: ActionRequest[] = [];
  constructor(
    private readonly answer: TrustDecision | (() => Promise<TrustDecision>) = {
      verdict: 'allow',
      basis: { kind: 'policy' },
    },
  ) {}

  async decide(request: ActionRequest): Promise<TrustDecision> {
    this.requests.push(request);
    return typeof this.answer === 'function' ? this.answer() : this.answer;
  }
}

const actionsFor = (
  session: FakeSession,
  options: {
    trust?: FakeTrust;
    barrier?: BrowserStepBarrier;
  } = {},
) =>
  new BrowserActions({
    browser: { cdp: true, open: async () => session } as BrowserCapability,
    barrier: options.barrier ?? new BrowserStepBarrier(() => 'agent'),
    ...(options.trust && { trust: options.trust }),
  });

const type = (ref: string, text = 'x'): BrowserStep => ({ kind: 'type', ref, text });
const click = (ref = 'e9'): BrowserStep => ({ kind: 'click', ref });

describe('BrowserActions (F09, S59)', () => {
  it('runs every fill through the barrier, one step at a time', async () => {
    const session = new FakeSession();
    let checks = 0;
    const barrier = new BrowserStepBarrier(() => {
      checks += 1;
      return 'agent';
    });
    const output = await actionsFor(session, { barrier }).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [
        type('e1'),
        { kind: 'select', ref: 'e2', option: 'France' },
        { kind: 'check', ref: 'e3' },
      ],
      ctx,
    });
    expect(checks).toBe(3);
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(3);
    expect(output.isError).toBeUndefined();
    expect(output.content).toContain('Ran type');
    expect(session.calls.some((call) => call.name === 'inspectTarget')).toBe(false);
  });

  it('stops a batch at the next step when the owner takes the browser', async () => {
    const session = new FakeSession();
    let mode: 'agent' | 'owner' = 'agent';
    session.afterAct = () => {
      mode = 'owner';
    };
    const output = await actionsFor(session, {
      barrier: new BrowserStepBarrier(() => mode),
    }).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [type('e1'), type('e2'), click('e3')],
      ctx,
    });
    expect(output.isError).toBe(true);
    expect(output.content).toContain('Ran type');
    expect(output.content).toMatch(/owner has control/i);
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(1);
  });

  it('classifies the committing step and names its target to the trust judge', async () => {
    const session = new FakeSession();
    const trust = new FakeTrust();
    const output = await actionsFor(session, { trust }).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [type('e1'), click('e9')],
      ctx,
    });
    expect(output.isError).toBeUndefined();
    expect(trust.requests).toHaveLength(1);
    expect(trust.requests[0]!.effect).toBe('external');
    expect(trust.requests[0]!.arguments.target).toBe(
      'button "Place order", submits POST to shop.example/order',
    );
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(2);
  });

  it('does not ask when a click is a same-site GET link', async () => {
    const session = new FakeSession();
    session.target = target({
      role: 'link',
      name: 'Hours',
      href: 'https://shop.example/hours',
      form: undefined,
    });
    const trust = new FakeTrust();
    const output = await actionsFor(session, { trust }).run({
      tool: 'browser.click',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [click('e9')],
      ctx,
    });
    expect(output.isError).toBeUndefined();
    expect(trust.requests).toHaveLength(0);
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(1);
  });

  it('keeps the earlier fills when the card is declined, and names the step that did not run', async () => {
    const session = new FakeSession();
    const trust = new FakeTrust({
      verdict: 'deny',
      basis: { kind: 'none' },
      reason: 'The owner declined this action.',
    });
    const output = await actionsFor(session, { trust }).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [type('e1'), type('e2'), click('e9')],
      ctx,
    });
    expect(output.isError).toBe(true);
    expect(output.content).toContain('Ran type');
    expect(output.content).toContain('Step 3 of 3 (click @e9) did not run');
    expect(output.content).toContain('The owner declined this action.');
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(2);
  });

  it('pauses before the committing step until the owner answers', async () => {
    const session = new FakeSession();
    let answer!: (decision: TrustDecision) => void;
    const trust = new FakeTrust(
      () =>
        new Promise<TrustDecision>((resolve) => {
          answer = resolve;
        }),
    );
    const running = actionsFor(session, { trust }).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [type('e1'), click('e9')],
      ctx,
    });
    // The fill has run; the click is waiting on the card and has not reached the browser.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(1);
    answer({ verdict: 'allow', basis: { kind: 'owner', detail: 'approved' } });
    const output = await running;
    expect(output.isError).toBeUndefined();
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(2);
  });

  it('returns the dialog an action opened, and answers it on the next call', async () => {
    const session = new FakeSession();
    session.changes.push(
      change({ dialog: { type: 'confirm', text: 'Delete this item?' } }),
      change(),
    );
    const trust = new FakeTrust();
    const actions = actionsFor(session, { trust });
    const opened = await actions.run({
      tool: 'browser.click',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [click('e9')],
      ctx,
    });
    expect(opened.content).toContain('Dialog: confirm');
    expect(opened.content).toContain('browser.dialog({ accept: true })');
    expect(opened.observation).toMatchObject({ target: 'browser:session-1' });

    const answered = await actions.run({
      tool: 'browser.dialog',
      sessionId: 'session-1',
      steps: [{ kind: 'dialog', accept: false }],
      ctx,
    });
    expect(answered.isError).toBeUndefined();
    expect(session.calls.at(-1)?.steps?.[0]).toEqual({ kind: 'dialog', accept: false });
    // Dismissing is a read: no card and no judge.
    expect(trust.requests).toHaveLength(1);
  });

  it('sends the full body only after a navigation, and marks it as the one observation', async () => {
    const session = new FakeSession();
    session.changes.push(
      change({
        revision: 2,
        url: 'https://shop.example/orders',
        title: 'Orders',
        snapshot: {
          url: 'https://shop.example/orders',
          title: 'Orders',
          revision: 2,
          snapshot: 's13',
          lines: ['- heading "Orders"'],
          total: 1,
          interactive: 0,
          offset: 0,
          truncated: false,
        },
      }),
    );
    const trust = new FakeTrust();
    const output = await actionsFor(session, { trust }).run({
      tool: 'browser.click',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [click('e9')],
      ctx,
    });
    expect(output.content).toContain('URL: https://shop.example/orders');
    expect(output.content).toContain('snapshot s13');
    expect(output.content).toContain('The previous snapshot is superseded');
    expect(output.data).toMatchObject({ snapshot: 's13' });
    expect(output.observation).toEqual({
      target: 'browser:session-1',
      label: 'page Orders after Ran click',
    });
  });

  it('stops before the next step when a fill navigates', async () => {
    const session = new FakeSession();
    session.changes.push(
      change({
        revision: 2,
        snapshot: {
          url: STATE.url,
          title: STATE.title,
          revision: 2,
          snapshot: 's13',
          lines: [],
          total: 0,
          interactive: 0,
          offset: 0,
          truncated: false,
        },
      }),
    );
    const output = await actionsFor(session).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [type('e1'), click('e9')],
      ctx,
    });
    expect(output.content).toContain('The page changed; the remaining steps did not run');
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(1);
  });

  it('refuses a batch that hides two committing steps', async () => {
    const session = new FakeSession();
    const output = await actionsFor(session).run({
      tool: 'browser.act',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [click('e1'), click('e2')],
      ctx,
    });
    expect(output.isError).toBe(true);
    expect(output.content).toMatch(/at most one committing step/);
    expect(session.calls).toHaveLength(0);
  });

  it('turns a stale target into an error before the step runs', async () => {
    const session = new FakeSession();
    session.target = new Error('Snapshot s12 is stale: take a new snapshot.');
    const output = await actionsFor(session).run({
      tool: 'browser.click',
      sessionId: 'session-1',
      snapshot: 's12',
      steps: [click('e9')],
      ctx,
    });
    expect(output.isError).toBe(true);
    expect(output.content).toContain('take a new snapshot');
    expect(session.calls.filter((call) => call.name === 'act')).toHaveLength(0);
  });
});
