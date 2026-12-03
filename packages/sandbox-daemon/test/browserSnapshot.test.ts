import { describe, expect, it } from 'vitest';
import {
  assignSnapshotRefs,
  findInSnapshot,
  mergeCapturedSnapshot,
  nodesFromAxTree,
  pageSnapshot,
  pageText,
  snapshotLine,
  type AxNodeLike,
  type CapturedSnapshot,
} from '../src/browserSnapshot.js';

const box = (x: number, y: number, width = 100, height = 20) => ({ x, y, width, height });

const node = (
  nodeId: string,
  role: string,
  name?: string,
  extra: Partial<AxNodeLike> = {},
): AxNodeLike => ({
  nodeId,
  role: { value: role },
  ...(name && { name: { value: name } }),
  ...extra,
});

describe('building a snapshot from the accessibility tree (F09, S58)', () => {
  const ax: AxNodeLike[] = [
    node('1', 'RootWebArea', 'Example'),
    node('2', 'heading', 'Opening hours', {
      parentId: '1',
      backendDOMNodeId: 10,
      properties: [{ name: 'level', value: { value: 1 } }],
    }),
    node('3', 'StaticText', 'Opening hours', { parentId: '2', backendDOMNodeId: 11 }),
    node('4', 'StaticText', 'Monday to Friday, 9 to 17.', { parentId: '1', backendDOMNodeId: 12 }),
    node('5', 'link', 'Search', { parentId: '1', backendDOMNodeId: 13 }),
    node('6', 'StaticText', 'Search', { parentId: '5', backendDOMNodeId: 14 }),
    node('7', 'button', 'Place order', { parentId: '1', backendDOMNodeId: 15 }),
    node('8', 'StaticText', 'hidden', { parentId: '1', ignored: true }),
  ];
  const boxes = new Map([
    [10, box(0, 0)],
    [11, box(0, 0)],
    [12, box(0, 40)],
    [13, box(0, 900)],
    [14, box(0, 900)],
    [15, box(0, 80)],
  ]);

  it('orders viewport elements, other interactive elements, then headings and text', () => {
    const nodes = assignSnapshotRefs(
      nodesFromAxTree(ax, boxes, { width: 1920, height: 300, scrollY: 0 }),
    );
    const ordered = pageSnapshot(
      { url: 'https://example.com/', title: 'Example', snapshot: 's1', revision: 2, nodes },
      {},
    );
    expect(ordered.lines).toEqual([
      '- button "Place order" @e2',
      '- link "Search" @e1',
      '- heading "Opening hours" [level=1]',
      '- text "Monday to Friday, 9 to 17."',
    ]);
    expect(ordered.interactive).toBe(2);
    expect(ordered.total).toBe(4);
    expect(ordered.truncated).toBe(false);
  });

  it('assigns refs to interactive nodes only and keeps values and states', () => {
    const nodes = assignSnapshotRefs(
      nodesFromAxTree(
        [
          node('1', 'textbox', 'Email', {
            value: { value: 'a@b.c' },
            properties: [{ name: 'required', value: { value: true } }],
          }),
          node('2', 'checkbox', 'Remember', {
            properties: [{ name: 'checked', value: { value: true } }],
          }),
        ],
        new Map(),
        { width: 1920, height: 1080, scrollY: 0 },
      ),
    );
    expect(nodes.map((entry) => entry.ref)).toEqual(['e1', 'e2']);
    expect(snapshotLine(nodes[0]!)).toBe('- textbox "Email" value="a@b.c" @e1');
    expect(snapshotLine(nodes[1]!)).toBe('- checkbox "Remember" (checked) @e2');
  });

  it('collapses a named link and its StaticText into one line', () => {
    const nodes = nodesFromAxTree(
      [node('1', 'link', 'Search'), node('2', 'StaticText', 'Search', { parentId: '1' })],
      new Map(),
      { width: 1920, height: 1080, scrollY: 0 },
    );
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.role).toBe('link');
  });
});

describe('paging a snapshot (F09, S58)', () => {
  const nodes = assignSnapshotRefs(
    Array.from(
      { length: 12 },
      (_, index) =>
        ({
          role: 'link',
          name: `Link ${index}`,
          interactive: true,
          heading: false,
          inViewport: false,
        }) as const,
    ),
  );
  const captured: CapturedSnapshot = {
    url: 'https://example.com/',
    title: 'Example',
    snapshot: 's7',
    revision: 4,
    nodes,
  };

  it('pages by offset with the budget and says where to continue', () => {
    const first = pageSnapshot(captured, { budget: 80 });
    expect(first.offset).toBe(0);
    expect(first.total).toBe(12);
    expect(first.interactive).toBe(12);
    expect(first.truncated).toBe(true);
    expect(first.nextOffset).toBe(first.lines.length);
    expect(first.lines.length).toBeLessThan(12);

    const second = pageSnapshot(captured, { offset: first.nextOffset, budget: 80 });
    expect(second.offset).toBe(first.nextOffset);
    expect(second.lines[0]).not.toBe(first.lines[0]);

    // Walking the pages reaches the end exactly once.
    let offset: number | undefined = 0;
    let seen = 0;
    while (offset !== undefined) {
      const page = pageSnapshot(captured, { offset, budget: 60 });
      seen += page.lines.length;
      offset = page.nextOffset;
      expect(page.lines.length).toBeGreaterThan(0);
    }
    expect(seen).toBe(12);
  });

  it('always returns one line even when it alone exceeds the budget', () => {
    const page = pageSnapshot(captured, { budget: 1 });
    expect(page.lines).toHaveLength(1);
    expect(page.nextOffset).toBe(1);
  });

  it('clamps an offset past the end rather than throwing', () => {
    const page = pageSnapshot(captured, { offset: 99 });
    expect(page.lines).toEqual([]);
    expect(page.offset).toBe(12);
    expect(page.truncated).toBe(false);
  });
});

describe('paging visible text (F09, S58)', () => {
  it('pages by character offset and never splits a surrogate pair', () => {
    const text = `${'a'.repeat(5)}😀${'b'.repeat(5)}`;
    const first = pageText(text, { budget: 6 });
    // The budget lands inside the emoji; the page includes the whole pair rather than half of it.
    expect(first.text).toBe('aaaaa😀');
    expect(first.nextOffset).toBe(7);
    const second = pageText(text, { offset: 5, budget: 1 });
    expect(second.text).toBe('😀');
    expect(second.nextOffset).toBe(7);
    const third = pageText(text, { offset: 7, budget: 3 });
    expect(third.text).toBe('bbb');
    expect(third.nextOffset).toBe(10);
  });

  it('reports the full length and the end', () => {
    const page = pageText('hello', { budget: 100 });
    expect(page).toMatchObject({ text: 'hello', total: 5, offset: 0, truncated: false });
  });
});

describe('finding in a snapshot (F09, S58)', () => {
  const captured: CapturedSnapshot = {
    url: 'https://example.com/',
    title: 'Example',
    snapshot: 's2',
    revision: 1,
    nodes: assignSnapshotRefs(
      nodesFromAxTree(
        [
          node('1', 'button', 'Search'),
          node('2', 'heading', 'Search results'),
          node('3', 'StaticText', 'Nothing found.'),
          node('4', 'link', 'Back to search'),
        ],
        new Map(),
        { width: 1920, height: 1080, scrollY: 0 },
      ),
    ),
  };

  it('matches a name substring and keeps refs on interactive elements', () => {
    const found = findInSnapshot(captured, { name: 'search' });
    expect(found.lines).toEqual([
      '- button "Search" @e1',
      '- heading "Search results"',
      '- link "Back to search" @e2',
    ]);
    expect(found.total).toBe(3);
    expect(found.snapshot).toBe('s2');
  });

  it('matches a role, exactly when asked', () => {
    expect(findInSnapshot(captured, { role: 'button' }).lines).toEqual(['- button "Search" @e1']);
    // Chromium calls leaf text StaticText; the model searches for the role it reads: text.
    expect(findInSnapshot(captured, { role: 'text' }).lines).toEqual(['- text "Nothing found."']);
    expect(findInSnapshot(captured, { name: 'search', exact: true }).lines).toEqual([
      '- button "Search" @e1',
    ]);
    expect(findInSnapshot(captured, { name: 'Nothing', role: 'heading' }).total).toBe(0);
  });

  it('caps matches and says it truncated', () => {
    const found = findInSnapshot(captured, { name: 'search' }, { limit: 2 });
    expect(found.lines).toHaveLength(2);
    expect(found.truncated).toBe(true);
    expect(found.total).toBe(3);
  });
});

describe('merging an action’s fresh tree into the registered snapshot (F09, S59)', () => {
  const registered = (): CapturedSnapshot => ({
    url: 'https://shop.example/checkout',
    title: 'Checkout',
    snapshot: 's12',
    revision: 3,
    nodes: assignSnapshotRefs(
      nodesFromAxTree(
        [
          node('1', 'textbox', 'Email', { value: { value: '' }, backendDOMNodeId: 10 }),
          node('2', 'button', 'Place order', { backendDOMNodeId: 11 }),
          node('3', 'link', 'Sign in', { backendDOMNodeId: 12 }),
          node('4', 'StaticText', 'Your order', { backendDOMNodeId: 13 }),
        ],
        new Map(),
        { width: 1920, height: 1080, scrollY: 0 },
      ),
    ),
  });

  it('keeps refs for elements that stayed, updates a value and adds a fresh ref', () => {
    const previous = registered();
    const fresh = nodesFromAxTree(
      [
        node('1', 'textbox', 'Email', { value: { value: 'a@b.c' }, backendDOMNodeId: 10 }),
        node('2', 'button', 'Place order', { backendDOMNodeId: 11 }),
        node('3', 'button', 'Pay now', { backendDOMNodeId: 14 }),
        node('4', 'StaticText', 'Your order', { backendDOMNodeId: 13 }),
      ],
      new Map(),
      { width: 1920, height: 1080, scrollY: 0 },
    );
    const diff = mergeCapturedSnapshot(previous, fresh);
    expect(diff.tooLarge).toBe(false);
    expect(diff.changed).toEqual(['- textbox "Email" value="a@b.c" @e1']);
    expect(diff.added).toEqual(['- button "Pay now" @e4']);
    expect(diff.removed).toEqual(['- link "Sign in" @e3']);
    // The old refs still resolve to the same backend nodes, and the new one gets the next id.
    expect(diff.captured.snapshot).toBe('s12');
    expect(diff.captured.nodes.find((entry) => entry.backendNodeId === 10)?.ref).toBe('e1');
    expect(diff.captured.nodes.find((entry) => entry.backendNodeId === 14)?.ref).toBe('e4');
    expect(diff.captured.nodes.some((entry) => entry.backendNodeId === 12)).toBe(false);
  });

  it('calls a diff too large when more lines changed than the limit', () => {
    const previous = registered();
    const fresh = nodesFromAxTree(
      Array.from({ length: 4 }, (_, index) =>
        node(`${index + 1}`, 'button', `New ${index}`, { backendDOMNodeId: 20 + index }),
      ),
      new Map(),
      { width: 1920, height: 1080, scrollY: 0 },
    );
    const diff = mergeCapturedSnapshot(previous, fresh, { limit: 2 });
    expect(diff.tooLarge).toBe(true);
    expect(diff.added).toHaveLength(4);
    expect(diff.removed).toHaveLength(3);
  });
});
