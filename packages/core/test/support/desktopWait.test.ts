import { describe, expect, it, vi } from 'vitest';
import type {
  DesktopA11yTree,
  DesktopA11yTreeNode,
  DesktopWindow,
} from '../../src/ports/SandboxDriver.js';
import { describeTreeTail, describeWindows, waitForDesktop } from './desktopWait.js';

const windowItem = (id: string, title: string, app?: string): DesktopWindow => ({
  id,
  title,
  x: 10,
  y: 20,
  width: 800,
  height: 600,
  desktop: 0,
  ...(app && { app }),
});

const node = (
  ref: string,
  role: string,
  extra: Partial<DesktopA11yTreeNode> = {},
): DesktopA11yTreeNode => ({
  ref,
  depth: 1,
  role,
  states: [],
  actions: [],
  ...extra,
});

const tree: DesktopA11yTree = {
  app: 'soffice',
  window: 'Question',
  snapshot: 's7',
  nodes: [
    node('e1', 'dialog', { depth: 0, name: 'Question' }),
    node('e2', 'push button', { name: 'Use Text CSV Format', actions: ['click'] }),
    node('e3', 'text', { name: 'Name', value: '/workspace/calc.csv' }),
  ],
  total: 3,
  truncated: false,
};

describe('waitForDesktop', () => {
  it('returns without calling the diagnostics when the check passes', async () => {
    const onTimeout = vi.fn(async () => 'never shown');
    await waitForDesktop({ check: async () => true, what: 'the window', pollMs: 0, onTimeout });
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('keeps polling until the check passes', async () => {
    let tries = 0;
    await waitForDesktop({
      check: async () => ++tries === 3,
      what: 'the window',
      timeoutMs: 1_000,
      pollMs: 0,
    });
    expect(tries).toBe(3);
  });

  it('appends the evidence to the error when it times out', async () => {
    const error = await waitForDesktop({
      check: async () => false,
      what: 'the saved calc.csv',
      timeoutMs: 0,
      onTimeout: async () => 'Windows at the timeout: none.',
    }).catch((failure: Error) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'the saved calc.csv did not become ready\n\nWindows at the timeout: none.',
    );
  });

  it('still reports the timeout when the diagnostics themselves fail', async () => {
    const error = await waitForDesktop({
      check: async () => false,
      what: 'the Calc window',
      timeoutMs: 0,
      onTimeout: async () => {
        throw new Error('the sandbox is gone');
      },
    }).catch((failure: Error) => failure);
    expect((error as Error).message).toContain('the Calc window did not become ready');
    expect((error as Error).message).toContain('the sandbox is gone');
  });
});

describe('describeWindows', () => {
  it('lists each window with its app, geometry and id', () => {
    const text = describeWindows([
      windowItem('0x1', 'LibreOffice Calc', 'soffice'),
      windowItem('0x2', 'Save', 'soffice'),
      windowItem('0x3', ''),
    ]);
    expect(text).toBe(
      [
        'Windows at the timeout (3):',
        '  "LibreOffice Calc" (soffice) 800x600 at 10,20 [0x1]',
        '  "Save" (soffice) 800x600 at 10,20 [0x2]',
        '  (untitled) 800x600 at 10,20 [0x3]',
      ].join('\n'),
    );
  });

  it('says so when no window is open', () => {
    expect(describeWindows([])).toBe('Windows at the timeout: none.');
  });
});

describe('describeTreeTail', () => {
  it('shows the header, the window of app-wide nodes and the tree tail', () => {
    const text = describeTreeTail({
      ...tree,
      windows: ['Question', 'LibreOffice Calc'],
      nodes: [
        node('e1', 'dialog', { depth: 0, name: 'Question', window: 'Question' }),
        node('e2', 'push button', {
          name: 'Use Text CSV Format',
          window: 'Question',
          actions: ['click'],
        }),
      ],
    });
    expect(text).toContain('"Question" (soffice) snapshot s7, 2 node(s).');
    expect(text).toContain('dialog "Question" in "Question" [e1]');
    expect(text).toContain('push button "Use Text CSV Format" in "Question" [e2]');
  });

  it('limits a long tree to its last nodes and says how many it left out', () => {
    const nodes = Array.from({ length: 30 }, (_, index) =>
      node(`e${index + 1}`, 'label', { name: `Node ${index + 1}` }),
    );
    const text = describeTreeTail({ ...tree, nodes, total: nodes.length }, 5);
    expect(text).toContain('30 node(s)');
    expect(text).not.toContain('"Node 24"');
    expect(text).toContain('"Node 26"');
    expect(text).toContain('"Node 30"');
    expect(text).toContain('(last 5 of 30)');
  });

  it('says when nothing was read, and when the tree had no nodes', () => {
    expect(describeTreeTail(undefined)).toBe('Last accessibility read: none.');
    expect(describeTreeTail({ ...tree, nodes: [], total: 0 })).toContain('(no nodes)');
  });

  it('keeps a long value or name on one line', () => {
    const text = describeTreeTail({
      ...tree,
      nodes: [node('e1', 'text', { name: 'a\nb'.repeat(60), value: 'v\n'.repeat(200) })],
      total: 1,
    });
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).not.toContain('\n');
    expect(lines[1]).toContain('"a b');
    expect(lines[1]!.length).toBeLessThan(300);
  });
});
