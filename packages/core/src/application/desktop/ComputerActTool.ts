import { z } from 'zod/v4';
import { DESKTOP_APPS, DESKTOP_KEYS, DESKTOP_MAX_LONG_SIDE } from '@shitsuji/sandbox-protocol';
import { asId, type SessionId } from '../../domain/model/ids.js';
import type {
  BrowserCapability,
  BrowserStep,
  BrowserTargetInfo,
  DesktopAction,
  DesktopCapability,
  DesktopRect,
  DesktopWindow,
  SandboxFiles,
} from '../../ports/SandboxDriver.js';
import {
  BaseTool,
  type Tool,
  type ToolContext,
  type ToolEffect,
  type ToolOutput,
} from '../../ports/Tool.js';
import { BrowserEffectClassifier } from '../browser/BrowserEffectClassifier.js';
import type { ApprovalService } from '../trust/ApprovalService.js';
import { actionRequest } from '../trust/ActionRequest.js';
import { runTrustedAction } from '../trust/TrustService.js';
import { PolicyOnlyTrust, type TrustPolicy } from '../trust/TrustPolicy.js';

const point = z.number().int().min(0).max(100_000);
const button = z.enum(['left', 'right', 'middle']).optional();
const region = z
  .object({
    x: point,
    y: point,
    width: z.number().int().positive().max(100_000),
    height: z.number().int().positive().max(100_000),
  })
  .strict();

const actionSchema = z.discriminatedUnion('action', [
  z
    .object({
      /** Take a fresh screenshot, no input. */
      action: z.literal('screenshot'),
    })
    .strict(),
  z
    .object({
      /** Click once at a point. */
      action: z.literal('click'),
      /** X in the latest screenshot's pixels. */
      x: point,
      /** Y in the latest screenshot's pixels. */
      y: point,
      /** Mouse button; left when omitted. */
      button,
    })
    .strict(),
  z
    .object({
      /** Click twice quickly at a point. */
      action: z.literal('double_click'),
      /** X in the latest screenshot's pixels. */
      x: point,
      /** Y in the latest screenshot's pixels. */
      y: point,
    })
    .strict(),
  z
    .object({
      /** Click with the right button at a point. */
      action: z.literal('right_click'),
      /** X in the latest screenshot's pixels. */
      x: point,
      /** Y in the latest screenshot's pixels. */
      y: point,
    })
    .strict(),
  z
    .object({
      /** Move the pointer, which also reveals hover menus. */
      action: z.literal('move'),
      /** X in the latest screenshot's pixels. */
      x: point,
      /** Y in the latest screenshot's pixels. */
      y: point,
    })
    .strict(),
  z
    .object({
      /** Press, move and release, for selection and drag and drop. */
      action: z.literal('drag'),
      /** Start X in the latest screenshot's pixels. */
      fromX: point,
      /** Start Y in the latest screenshot's pixels. */
      fromY: point,
      /** End X in the latest screenshot's pixels. */
      toX: point,
      /** End Y in the latest screenshot's pixels. */
      toY: point,
      /** Mouse button; left when omitted. */
      button,
    })
    .strict(),
  z
    .object({
      /** Turn the wheel at a point. */
      action: z.literal('scroll'),
      /** X in the latest screenshot's pixels. */
      x: point,
      /** Y in the latest screenshot's pixels. */
      y: point,
      /** Which way the wheel turns. */
      direction: z.enum(['up', 'down', 'left', 'right']),
      /** Wheel notches; one when omitted. */
      amount: z.number().int().min(1).max(20).default(1),
    })
    .strict(),
  z
    .object({
      /** Type text into whatever has keyboard focus. */
      action: z.literal('type'),
      /** The characters, passed as one argument and never as a shell string. */
      text: z.string().min(1).max(10_000),
    })
    .strict(),
  z
    .object({
      /** Press one allow-listed key or chord. */
      action: z.literal('key'),
      /** The chord, from the protocol's desktop allow-list. */
      key: z.enum(DESKTOP_KEYS),
    })
    .strict(),
  z
    .object({
      /** Wait for the screen to settle, without input. */
      action: z.literal('wait'),
      /** How long, up to ten seconds. */
      ms: z.number().int().min(1).max(10_000),
    })
    .strict(),
  z
    .object({
      /** Open an allowed app; works without a vision model. */
      action: z.literal('launch_app'),
      /** One of the four apps the daemon allows. */
      app: z.enum(DESKTOP_APPS),
    })
    .strict(),
  z
    .object({
      /** Read the screen as text, for apps whose tree is missing. */
      action: z.literal('ocr'),
      /** Limit OCR to part of the screen. */
      region: region.optional(),
    })
    .strict(),
]);

type ComputerAction = z.infer<typeof actionSchema>;
type ActingAction = Exclude<ComputerAction, { action: 'screenshot' | 'wait' | 'ocr' }>;

const READ_ACTIONS = new Set<ComputerAction['action']>(['screenshot', 'move', 'ocr']);

/** What the browser guard needs: the F09 classifier and the same trust path as `browser.click`. */
export interface ComputerActOptions {
  /** The session's browser, when the driver has one. */
  browser?: BrowserCapability;
  /** The trust policy; a bare policy engine refuses an outside pixel action. */
  trust?: TrustPolicy;
  /** Records the end of an approved action. */
  approvals?: ApprovalService;
  /** The F09 classifier; one instance is stateless. */
  classifier?: BrowserEffectClassifier;
}

/** What the browser guard did with a committing pixel action. */
type GuardResult =
  { status: 'none' } | { status: 'ran' } | { status: 'refused'; output: ToolOutput };

/**
 * `computer.act` (S53): clicks, keys, typing, launch and OCR on the desktop. Every call ends with a
 * fresh scaled PNG written under `sessions/<sessionId>/images/` and returned as an S52 reference; the
 * text states the screenshot size and scale so coordinates map back.
 */
export class ComputerActTool extends BaseTool<typeof actionSchema> {
  readonly name = 'computer.act';
  readonly description =
    'Drive the desktop with pixels: screenshot, click/double/right, move, drag, scroll, type, key, wait, ' +
    'launch an allowed app, or OCR. Every result includes a fresh scaled screenshot.';
  readonly input = actionSchema;
  override readonly target = 'desktop' as const;
  override readonly untrustedOutput = true;
  /** How many screenshots this process has written, so two in one turn get different names. */
  private shots = 0;
  /** The scale of the last screenshot the model saw, per session; input coordinates use it. */
  private readonly screenshotScales = new Map<string, number>();

  private readonly trust: TrustPolicy;
  private readonly classifier: BrowserEffectClassifier;

  constructor(
    /** Where the screenshot bytes are written, under the session's images folder. */
    private readonly files: SandboxFiles,
    /** The driver's desktop: the pixels, input and OCR routes. */
    private readonly desktop: DesktopCapability,
    /** True while the owner holds the desktop; then only screenshot and OCR are allowed. */
    private readonly isOwner: () => boolean = () => false,
    /** The browser and trust path a committing pixel action in Chromium must use (#136). */
    private readonly options: ComputerActOptions = {},
  ) {
    super();
    this.trust = options.trust ?? new PolicyOnlyTrust();
    this.classifier = options.classifier ?? new BrowserEffectClassifier();
  }

  /**
   * The outer effect stays `write_local`: a desktop pixel action is local until the guard below finds
   * that Chromium is under the point, where the F09 classifier decides and the trust service may ask
   * (#136). `screenshot`, `move` and `ocr` are reads.
   */
  readonly effect: (args: ComputerAction) => ToolEffect = (args) =>
    READ_ACTIONS.has(args.action) ? 'read' : 'write_local';

  async run(args: ComputerAction, ctx: ToolContext): Promise<ToolOutput> {
    if (this.isOwner() && args.action !== 'screenshot' && args.action !== 'ocr') {
      return {
        content:
          'The owner has control of the desktop. Screenshots and OCR still work, but the agent ' +
          'cannot move, click, type or launch until the owner gives it back.',
        isError: true,
      };
    }
    let ocr: string | undefined;
    let scale = this.screenshotScales.get(ctx.sessionId);
    if (needsCoordinates(args.action) && scale === undefined) {
      const state = await this.desktop.state(ctx.signal);
      scale = Math.min(1, DESKTOP_MAX_LONG_SIDE / Math.max(state.width, state.height));
    }
    scale ??= 1;
    switch (args.action) {
      case 'screenshot':
        break;
      case 'ocr': {
        const result = await this.desktop.ocr(
          { ...(args.region && { region: toDisplayRect(args.region as DesktopRect, scale) }) },
          ctx.signal,
        );
        ocr = result.text;
        break;
      }
      case 'wait':
        await wait(args.ms, ctx.signal);
        break;
      case 'move':
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'drag':
      case 'scroll':
      case 'type':
      case 'key':
      case 'launch_app': {
        const guard = await this.browserGuard(args, scale, ctx);
        if (guard.status === 'refused') return guard.output;
        if (guard.status === 'none') {
          await this.desktop.act(toDesktopAction(args, scale), ctx.signal);
        }
        break;
      }
    }

    const screenshot = await this.desktop.screenshot({}, ctx.signal);
    this.screenshotScales.set(ctx.sessionId, screenshot.scale);
    const shot = ++this.shots;
    const ref = `sessions/${ctx.sessionId}/images/computer-${ctx.turnId}-${shot}.png`;
    const name = `computer-${ctx.turnId}-${shot}.png`;
    await this.files.writeBytes(await this.files.resolve(ref), screenshot.data);

    const lines = [
      describeAction(args),
      `Screenshot ${screenshot.width}x${screenshot.height} px (scale ${screenshot.scale.toFixed(2)} from ${screenshot.originalWidth}x${screenshot.originalHeight}). Coordinates are in that screenshot; I mapped them to the display.`,
    ];
    if (ocr !== undefined) lines.push(`OCR text:\n${ocr.slice(0, 8_000)}`);
    return {
      content: lines.join('\n'),
      data: {
        action: args.action,
        screenshot: {
          ref,
          width: screenshot.width,
          height: screenshot.height,
          scale: screenshot.scale,
          originalWidth: screenshot.originalWidth,
          originalHeight: screenshot.originalHeight,
        },
      },
      images: [{ mediaType: 'image/png', ref, name }],
    };
  }

  /**
   * The trust check for a committing pixel action in Chromium (#136). A click, double/right click or
   * Enter/Space is classified from the element under the point (or the focused element), through the
   * same F09 classifier and trust path as `browser.click`. A non-browser window, a point over a
   * desktop app, or a read (Tab, a GET search) is left as the local action it always was.
   *
   * The safe default when Chromium is under the point but the target cannot be read is `external`:
   * the element under a pixel is unknown, so the action goes to the trust service rather than running
   * unasked. With no trust service wired, `PolicyOnlyTrust` refuses that external action.
   */
  private async browserGuard(
    args: ActingAction,
    scale: number,
    ctx: ToolContext,
  ): Promise<GuardResult> {
    const step = committingStep(args);
    if (!step) return { status: 'none' };

    let windows: DesktopWindow[];
    try {
      windows = await this.desktop.windows(ctx.signal);
    } catch (error) {
      // Without the window list core cannot tell a browser from a local app. A committing pixel
      // input is not run on a guess (#136).
      return {
        status: 'refused',
        output: {
          content:
            `The ${args.action} was not run: the desktop windows could not be read, so what is ` +
            `under the input could not be checked. ${errorText(error)}`,
          isError: true,
        },
      };
    }

    const point = displayPoint(args, scale);
    const window = point ? topmostWindowAt(windows, point) : await this.focusedWindow(windows, ctx);
    if (!window || !isChromium(window)) return { status: 'none' };
    // A focused element belongs to one specific Chromium window. With several open, core cannot
    // say which one the session's page is, so it leaves the target unknown rather than guessing.
    const canInspect = point !== undefined || chromiumWindows(windows) === 1;

    let target: BrowserTargetInfo | undefined;
    if (this.options.browser && canInspect) {
      try {
        const inspected = this.options.browser.inspectInput
          ? await this.options.browser.inspectInput(asId<SessionId>(ctx.sessionId), {
              ...(point ?? {}),
            })
          : await (
              await this.options.browser.open(asId<SessionId>(ctx.sessionId))
            ).inspectInput({ ...(point ?? {}) });
        target = inspected.inPage ? inspected.target : undefined;
      } catch {
        // A browser that cannot answer leaves the target unknown, never allowed.
        target = undefined;
      }
    }

    const classification = this.classifier.classify({
      step,
      ...(target && { target }),
    });
    if (classification.effect === 'read' || classification.effect === 'write_local') {
      return { status: 'none' };
    }

    const described = target ? classification.target : unknownTargetText(args, point);
    const request = actionRequest({
      tool: this.name,
      arguments: {
        ...args,
        target: described,
      },
      effect: classification.effect,
      target: 'desktop',
    });
    const trusted = await runTrustedAction({
      policy: this.trust,
      ...(this.options.approvals && { approvals: this.options.approvals }),
      request,
      check: {
        turnId: ctx.turnId,
        sessionId: ctx.sessionId,
        signal: ctx.signal,
        ...(ctx.background !== undefined && { background: ctx.background }),
      },
      tool: this.name,
      log: ctx.log,
      run: () => this.desktop.act(toDesktopAction(args, scale), ctx.signal),
    });
    if (trusted.ran) return { status: 'ran' };
    return {
      status: 'refused',
      output: {
        content: `The ${args.action} did not run: ${trusted.reason}`,
        isError: true,
        data: {
          effect: classification.effect,
          target: described,
          ...(trusted.decision.actionHash && { actionHash: trusted.decision.actionHash }),
        },
      },
    };
  }

  /** The focused window when the driver reports one, else the topmost window it lists. */
  private async focusedWindow(
    windows: readonly DesktopWindow[],
    ctx: ToolContext,
  ): Promise<DesktopWindow | undefined> {
    try {
      const active = await this.desktop.activeWindow?.(ctx.signal);
      if (active) return active;
    } catch {
      // Fall through to the stacking order; an unknown focus still checks the topmost window.
    }
    return windows.at(-1);
  }
}

/** The committing step a pixel action stands for, or undefined when it cannot commit. */
function committingStep(args: ActingAction): BrowserStep | undefined {
  if (args.action === 'click' || args.action === 'double_click' || args.action === 'right_click') {
    return { kind: 'click' };
  }
  if (args.action === 'type' && /[\r\n]/.test(args.text)) {
    // xdotool types a newline as Return, which submits a focused form: judge it as that key (#136).
    return { kind: 'press', key: 'Enter' };
  }
  if (args.action !== 'key') return undefined;
  if (args.key === 'Return') return { kind: 'press', key: 'Enter' };
  if (args.key === 'space') return { kind: 'press', key: 'Space' };
  return undefined;
}

/** The display point a pointer action addresses, after undoing the screenshot scale. */
function displayPoint(args: ActingAction, scale: number): { x: number; y: number } | undefined {
  if (args.action !== 'click' && args.action !== 'double_click' && args.action !== 'right_click') {
    return undefined;
  }
  const map = (value: number) => Math.round(value / scale);
  return { x: map(args.x), y: map(args.y) };
}

/** The topmost listed window that contains a point; wmctrl lists windows bottom to top. */
function topmostWindowAt(
  windows: readonly DesktopWindow[],
  point: { x: number; y: number },
): DesktopWindow | undefined {
  for (let index = windows.length - 1; index >= 0; index--) {
    const window = windows[index]!;
    if (window.width <= 0 || window.height <= 0) continue;
    if (
      point.x >= window.x &&
      point.y >= window.y &&
      point.x < window.x + window.width &&
      point.y < window.y + window.height
    ) {
      return window;
    }
  }
  return undefined;
}

/** Chromium's WM_CLASS is `chromium` or `chromium-browser`, depending on the image. */
function isChromium(window: DesktopWindow): boolean {
  return (window.app ?? '').toLowerCase().includes('chromium');
}

function chromiumWindows(windows: readonly DesktopWindow[]): number {
  return windows.filter(isChromium).length;
}

function unknownTargetText(
  args: ActingAction,
  point: { x: number; y: number } | undefined,
): string {
  const where = point ? `at (${point.x}, ${point.y})` : 'with the keyboard focus';
  return `the browser element ${where} (the target could not be determined)`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The pixel-level tool, registered only when the driver has a desktop and the vision model can see. */
export function computerActTools(
  files: SandboxFiles,
  desktop: DesktopCapability,
  isOwner: () => boolean = () => false,
  options: ComputerActOptions = {},
): Tool[] {
  return [new ComputerActTool(files, desktop, isOwner, options)];
}

function toDesktopAction(
  args: Exclude<ComputerAction, { action: 'screenshot' | 'wait' | 'ocr' }>,
  scale: number,
): DesktopAction {
  const map = (value: number) => Math.round(value / scale);
  switch (args.action) {
    case 'move':
      return { kind: 'move', x: map(args.x), y: map(args.y) };
    case 'click':
      return {
        kind: 'click',
        x: map(args.x),
        y: map(args.y),
        ...(args.button && { button: args.button }),
      };
    case 'double_click':
      return { kind: 'double_click', x: map(args.x), y: map(args.y) };
    case 'right_click':
      return { kind: 'right_click', x: map(args.x), y: map(args.y) };
    case 'drag':
      return {
        kind: 'drag',
        fromX: map(args.fromX),
        fromY: map(args.fromY),
        toX: map(args.toX),
        toY: map(args.toY),
        ...(args.button && { button: args.button }),
      };
    case 'scroll':
      return {
        kind: 'scroll',
        x: map(args.x),
        y: map(args.y),
        direction: args.direction,
        amount: args.amount,
      };
    case 'type':
      return { kind: 'type', text: args.text };
    case 'key':
      return { kind: 'key', key: args.key };
    case 'launch_app':
      return { kind: 'launch_app', app: args.app };
  }
}

const needsCoordinates = (action: ComputerAction['action']): boolean =>
  ['move', 'click', 'double_click', 'right_click', 'drag', 'scroll', 'ocr'].includes(action);

function toDisplayRect(rect: DesktopRect, scale: number): DesktopRect {
  const map = (value: number) => Math.round(value / scale);
  return {
    x: map(rect.x),
    y: map(rect.y),
    width: Math.max(1, map(rect.width)),
    height: Math.max(1, map(rect.height)),
  };
}

function describeAction(args: ComputerAction): string {
  switch (args.action) {
    case 'screenshot':
      return 'Took a screenshot.';
    case 'ocr':
      return 'Read the screen with OCR.';
    case 'wait':
      return `Waited ${args.ms} ms.`;
    case 'move':
      return `Moved the pointer to (${args.x}, ${args.y}).`;
    case 'click':
      return `Clicked ${args.button ?? 'left'} at (${args.x}, ${args.y}).`;
    case 'double_click':
      return `Double-clicked at (${args.x}, ${args.y}).`;
    case 'right_click':
      return `Right-clicked at (${args.x}, ${args.y}).`;
    case 'drag':
      return `Dragged from (${args.fromX}, ${args.fromY}) to (${args.toX}, ${args.toY}).`;
    case 'scroll':
      return `Scrolled ${args.direction} ${args.amount} at (${args.x}, ${args.y}).`;
    case 'type':
      return `Typed ${args.text.length} characters.`;
    case 'key':
      return `Pressed ${args.key}.`;
    case 'launch_app':
      return `Launched ${args.app}.`;
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Stopped'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('Stopped'));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}
