import type {
  DesktopA11yTree,
  DesktopA11yTreeNode,
  DesktopWindow,
} from '../../src/ports/SandboxDriver.js';

/** The pause between two checks of a desktop wait; short enough for a dialog to settle, long enough to be cheap. */
export const DESKTOP_POLL_MS = 500;

/** How a wait is polled, and what to collect when it runs out of time. */
export interface DesktopWaitOptions {
  /** The condition; returns true once the thing is there. */
  check: () => Promise<boolean>;
  /** What the wait is for, at the start of the error, e.g. "the Save dialog". */
  what: string;
  /** How long to keep trying. */
  timeoutMs?: number;
  /** How often to poll; tests pass 0 to check immediately. */
  pollMs?: number;
  /**
   * Called once, only when the wait times out, and its text is appended to the error. It is the
   * hook for evidence (the window list, the last tree, the workspace listing) that makes an
   * intermittent CI failure diagnosable without a rerun (#170).
   */
  onTimeout?: () => Promise<string | undefined>;
}

/**
 * Polls `check` until it passes, then throws `<what> did not become ready` with the evidence from
 * `onTimeout` on the next line. Diagnostics run only after a failure: a passing wait prints
 * nothing and makes no extra desktop calls.
 */
export const waitForDesktop = async ({
  check,
  what,
  timeoutMs = 90_000,
  pollMs = DESKTOP_POLL_MS,
  onTimeout,
}: DesktopWaitOptions): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  let details: string | undefined;
  if (onTimeout) {
    try {
      details = (await onTimeout())?.trim();
    } catch (error) {
      // The failure being reported matters more than the failure to describe it.
      details = `The timeout diagnostics failed too: ${(error as Error).message}`;
    }
  }
  throw new Error(
    details ? `${what} did not become ready\n\n${details}` : `${what} did not become ready`,
  );
};

/** One window per line, in the same shape `desktop.windows` reports them. */
export const describeWindows = (windows: readonly DesktopWindow[]): string => {
  if (windows.length === 0) return 'Windows at the timeout: none.';
  const lines = windows.map((window) => {
    const title = window.title ? `"${window.title}"` : '(untitled)';
    const app = window.app ? ` (${window.app})` : '';
    return `  ${title}${app} ${window.width}x${window.height} at ${window.x},${window.y} [${window.id}]`;
  });
  return `Windows at the timeout (${windows.length}):\n${lines.join('\n')}`;
};

/** A node's name, value and window cut to one readable line. */
const describeNode = (node: DesktopA11yTreeNode): string => {
  const oneLine = (text: string, max: number): string => text.replace(/\s+/g, ' ').slice(0, max);
  const name = node.name ? ` "${oneLine(node.name, 80)}"` : '';
  const value = node.value ? ` value "${oneLine(node.value, 120)}"` : '';
  const window = node.window ? ` in "${oneLine(node.window, 80)}"` : '';
  return `${'  '.repeat(Math.min(node.depth, 8))}${node.role}${name}${value}${window} [${node.ref}]`;
};

/**
 * The last nodes of the last tree read, which is the tail of what the accessibility helper
 * returned when the test gave up. The header says which window it was and whether it was cut.
 */
export const describeTreeTail = (tree: DesktopA11yTree | undefined, limit = 15): string => {
  if (!tree) return 'Last accessibility read: none.';
  const header =
    `Last accessibility read: "${tree.window}" (${tree.app}) snapshot ${tree.snapshot}, ` +
    `${tree.nodes.length} node(s)${tree.truncated ? ', truncated' : ''}.`;
  if (tree.nodes.length === 0) return `${header}\n  (no nodes)`;
  const tail = tree.nodes.slice(-limit);
  const more =
    tree.nodes.length > tail.length ? `\n  (last ${tail.length} of ${tree.nodes.length})` : '';
  return `${header}\n${tail.map(describeNode).join('\n')}${more}`;
};
