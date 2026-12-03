import type {
  BrowserFindReply,
  BrowserReadReply,
  BrowserSnapshotReply,
} from '@shitsuji/sandbox-protocol';
import { BROWSER_SNAPSHOT_BUDGET } from '@shitsuji/sandbox-protocol';

/** One element or text node of a captured page, before it is paged. */
export interface BrowserSnapshotNode {
  /** `e12` for an interactive element; it maps to a backend node id in the session. */
  ref?: string;
  /** The accessibility role, e.g. `button` or `heading`. */
  role: string;
  /** The accessible name, one line. */
  name?: string;
  /** The field's value, when it has one. */
  value?: string;
  /** The states the model needs: checked, disabled, selected, expanded, focused. */
  states?: string[];
  /** A heading's level. */
  level?: number;
  /** True for links, buttons, fields, menus and options. */
  interactive: boolean;
  /** True for a heading, which is ordered with the text. */
  heading: boolean;
  /** True when the element's box intersects the viewport at capture time. */
  inViewport: boolean;
  /** The Chromium backend node id a future action resolves the ref to. */
  backendNodeId?: number;
}

/** One registered snapshot: the page state and every node it was built from. */
export interface CapturedSnapshot {
  url: string;
  title: string;
  snapshot: string;
  revision: number;
  nodes: readonly BrowserSnapshotNode[];
}

/** A rectangular box in document coordinates, as Chromium's DOM snapshot reports it. */
export interface SnapshotBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The viewport a snapshot was taken in; document boxes are compared against it. */
export interface SnapshotViewport {
  width: number;
  height: number;
  /** The document's vertical scroll offset. */
  scrollY: number;
}

/** A name/role question, as the find route receives one. */
export interface SnapshotQuery {
  name?: string;
  role?: string;
  exact?: boolean;
}

/** What changed in a page after an action, so core can answer with a small diff (S59). */
export interface SnapshotDiff {
  /** The registered snapshot after the merge; refs from before the action still resolve. */
  captured: CapturedSnapshot;
  /** New interactive elements, as snapshot lines with their fresh refs. */
  added: string[];
  /** Interactive elements that went away, as the lines the previous snapshot showed. */
  removed: string[];
  /** Interactive elements whose value or label changed, with their existing refs. */
  changed: string[];
  /** True when the diff is too large to be a useful report; the caller sends a fresh snapshot. */
  tooLarge: boolean;
}

/** A diff larger than this is not worth sending line by line; a fresh snapshot replaces it (F09). */
export const BROWSER_DIFF_LIMIT = 50;

/** The roles a model can act on (F09): links, buttons, fields, menus and options. */
const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);

/** Roles that carry visible text; a structural node with no name is not a line. */
const TEXT_ROLES = new Set([
  'StaticText',
  'caption',
  'cell',
  'code',
  'definition',
  'emphasis',
  'label',
  'listitem',
  'paragraph',
  'strong',
  'term',
]);

/** Roles that add no meaning to the model and are skipped even when they have a name. */
const SKIPPED_ROLES = new Set(['LineBreak', 'InlineTextBox', 'generic', 'none', 'presentation']);

const SHOWN_STATES = new Set(['checked', 'disabled', 'expanded', 'focused', 'selected']);

const MAX_LINE_CHARS = 400;
const MAX_NAME_CHARS = 300;

/**
 * Turns Chromium's flat accessibility tree into the ordered lines a snapshot is built from. The
 * order is: elements whose box is in the viewport, the remaining interactive elements, then
 * headings and text, each group in document order. Boxes come from `DOMSnapshot.captureSnapshot`,
 * matched by backend node id, so a node without a box (hidden or not rendered) sorts with the rest.
 */
export function nodesFromAxTree(
  axNodes: readonly AxNodeLike[],
  boxes: ReadonlyMap<number, SnapshotBox>,
  viewport: SnapshotViewport,
): BrowserSnapshotNode[] {
  const byId = new Map<string, AxNodeLike>();
  for (const node of axNodes) byId.set(node.nodeId, node);

  const namedAncestor = (node: AxNodeLike): AxNodeLike | undefined => {
    let current = node.parentId ? byId.get(node.parentId) : undefined;
    const seen = new Set<string>([node.nodeId]);
    let levels = 0;
    while (current && levels < 4 && !seen.has(current.nodeId)) {
      seen.add(current.nodeId);
      const name = clean(current.name?.value);
      const role = current.role?.value ?? '';
      if (name && (INTERACTIVE_ROLES.has(role) || role === 'heading')) return current;
      current = current.parentId ? byId.get(current.parentId) : undefined;
      levels += 1;
    }
    return undefined;
  };

  const nodes: BrowserSnapshotNode[] = [];
  let previousLine = '';
  for (const ax of axNodes) {
    if (ax.ignored || !ax.role?.value || SKIPPED_ROLES.has(ax.role.value)) continue;
    const role = ax.role.value;
    const name = clean(ax.name?.value);
    const value = clean(ax.value?.value);
    const interactive = INTERACTIVE_ROLES.has(role);
    const heading = role === 'heading';
    const text = TEXT_ROLES.has(role);
    if (!interactive && !heading && !text) continue;
    if (!name && !value && !interactive) continue;

    // a named link or heading owns its inline StaticText: do not print the text twice.
    if (text && name) {
      const owner = namedAncestor(ax);
      if (owner && clean(owner.name?.value) === name) continue;
    }

    const line = lineFor({
      role,
      name,
      value,
      interactive,
      heading,
      level: propertyNumber(ax, 'level'),
      states: statesOf(ax),
    });
    if (line === previousLine) continue;
    previousLine = line;

    const box = ax.backendDOMNodeId !== undefined ? boxes.get(ax.backendDOMNodeId) : undefined;
    const states = statesOf(ax);
    const level = propertyNumber(ax, 'level');
    nodes.push({
      role,
      ...(name && { name: truncate(name, MAX_NAME_CHARS) }),
      ...(value && { value: truncate(value, MAX_LINE_CHARS) }),
      ...(states.length && { states }),
      ...(heading && level !== undefined && { level }),
      interactive,
      heading,
      inViewport: interactive && box ? boxInViewport(box, viewport) : false,
      ...(ax.backendDOMNodeId !== undefined && { backendNodeId: ax.backendDOMNodeId }),
    });
  }
  return nodes;
}

/** Assigns `e1`, `e2`… to the interactive nodes, in the snapshot's document order. */
export function assignSnapshotRefs(nodes: readonly BrowserSnapshotNode[]): BrowserSnapshotNode[] {
  let next = 0;
  return nodes.map((node) => {
    if (!node.interactive) return node;
    next += 1;
    return { ...node, ref: `e${next}` };
  });
}

/**
 * Folds a fresh AX tree into the registered snapshot after an action that did not navigate (S59).
 * A node that is still there keeps its ref, so the next step of a batch can use refs from the tree it
 * already has; only a new interactive element gets a new ref. The caller decides whether the change is
 * small enough to report as a diff or should become a fresh snapshot.
 */
export function mergeCapturedSnapshot(
  previous: CapturedSnapshot,
  fresh: readonly BrowserSnapshotNode[],
  options: { limit?: number } = {},
): SnapshotDiff {
  const limit = options.limit ?? BROWSER_DIFF_LIMIT;
  const before = new Map<number, BrowserSnapshotNode>();
  for (const node of previous.nodes) {
    if (node.backendNodeId !== undefined) before.set(node.backendNodeId, node);
  }
  let nextRef =
    previous.nodes.reduce((max, node) => {
      const value = node.ref ? Number.parseInt(node.ref.slice(1), 10) : 0;
      return Number.isFinite(value) ? Math.max(max, value) : max;
    }, 0) + 1;

  const nodes: BrowserSnapshotNode[] = [];
  const added: string[] = [];
  const changed: string[] = [];
  const seen = new Set<number>();
  for (const node of fresh) {
    const old = node.backendNodeId !== undefined ? before.get(node.backendNodeId) : undefined;
    if (old?.ref) {
      seen.add(node.backendNodeId!);
      const merged = { ...node, ref: old.ref };
      nodes.push(merged);
      if (old.interactive && !sameNode(old, merged)) changed.push(snapshotLine(merged));
      continue;
    }
    if (node.interactive) {
      const withRef = { ...node, ref: `e${nextRef++}` };
      nodes.push(withRef);
      added.push(snapshotLine(withRef));
      if (node.backendNodeId !== undefined) seen.add(node.backendNodeId);
      continue;
    }
    nodes.push(node);
    if (node.backendNodeId !== undefined) seen.add(node.backendNodeId);
  }

  const removed: string[] = [];
  for (const node of previous.nodes) {
    if (!node.interactive) continue;
    if (node.backendNodeId !== undefined && seen.has(node.backendNodeId)) continue;
    removed.push(snapshotLine(node));
  }

  const tooLarge = added.length + removed.length + changed.length > limit;
  return {
    captured: { ...previous, nodes },
    added,
    removed,
    changed,
    tooLarge,
  };
}

/** True when a node's label, value or shown state did not change. */
function sameNode(a: BrowserSnapshotNode, b: BrowserSnapshotNode): boolean {
  return (
    a.role === b.role &&
    (a.name ?? '') === (b.name ?? '') &&
    (a.value ?? '') === (b.value ?? '') &&
    (a.states ?? []).join(',') === (b.states ?? []).join(',') &&
    a.level === b.level
  );
}

/** The lines in the order the model should read them: viewport, other interactive, text. */
export function orderSnapshotNodes(nodes: readonly BrowserSnapshotNode[]): BrowserSnapshotNode[] {
  const viewport: BrowserSnapshotNode[] = [];
  const interactive: BrowserSnapshotNode[] = [];
  const text: BrowserSnapshotNode[] = [];
  for (const node of nodes) {
    if (!node.interactive) text.push(node);
    else if (node.inViewport) viewport.push(node);
    else interactive.push(node);
  }
  return [...viewport, ...interactive, ...text];
}

/** One node as the model sees it, e.g. `- textbox "Email" @e12 value=""`. */
export function snapshotLine(node: BrowserSnapshotNode): string {
  return lineFor(node);
}

/**
 * Pages a registered snapshot from `offset`, keeping the whole body at or under `budget` characters.
 * At least one line is always returned, so an offset can never stall; `nextOffset` names where the
 * next page starts and is absent at the end.
 */
export function pageSnapshot(
  captured: CapturedSnapshot,
  options: { offset?: number; budget?: number } = {},
): BrowserSnapshotReply {
  const budget = options.budget ?? BROWSER_SNAPSHOT_BUDGET;
  const ordered = orderSnapshotNodes(captured.nodes);
  const total = ordered.length;
  const offset = Math.min(Math.max(0, options.offset ?? 0), total);
  const lines: string[] = [];
  let used = 0;
  let index = offset;
  for (; index < total; index++) {
    const line = snapshotLine(ordered[index]!);
    const cost = line.length + (lines.length ? 1 : 0);
    if (lines.length > 0 && used + cost > budget) break;
    lines.push(line);
    used += cost;
  }
  const nextOffset = index < total ? index : undefined;
  return {
    url: captured.url,
    title: captured.title,
    snapshot: captured.snapshot,
    revision: captured.revision,
    lines,
    total,
    interactive: captured.nodes.filter((node) => node.interactive).length,
    offset,
    ...(nextOffset !== undefined && { nextOffset }),
    truncated: nextOffset !== undefined,
  };
}

/** Answers a name/role question from a captured snapshot; matches keep their own document order. */
export function findInSnapshot(
  captured: CapturedSnapshot,
  query: SnapshotQuery,
  options: { budget?: number; limit?: number } = {},
): BrowserFindReply {
  const budget = options.budget ?? BROWSER_SNAPSHOT_BUDGET;
  const limit = options.limit ?? 200;
  const matches = captured.nodes.filter((node) => matchesQuery(node, query));
  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const node of matches) {
    if (shown >= limit) break;
    const line = snapshotLine(node);
    const cost = line.length + (lines.length ? 1 : 0);
    if (lines.length > 0 && used + cost > budget) break;
    lines.push(line);
    used += cost;
    shown += 1;
  }
  return {
    url: captured.url,
    title: captured.title,
    snapshot: captured.snapshot,
    revision: captured.revision,
    lines,
    total: matches.length,
    truncated: shown < matches.length,
  };
}

/** Pages visible text by character offset, keeping a page at or under `budget` characters. */
export function pageText(
  text: string,
  options: { offset?: number; budget?: number } = {},
): Omit<BrowserReadReply, 'url' | 'title'> {
  const budget = options.budget ?? BROWSER_SNAPSHOT_BUDGET;
  const total = text.length;
  const offset = Math.min(Math.max(0, options.offset ?? 0), total);
  let end = Math.min(offset + budget, total);
  // Never split a surrogate pair: the next page would start with half a character. When the budget
  // lands inside one, include the whole pair (at most one character over the budget).
  if (end < total && isLowSurrogate(text.charCodeAt(end))) {
    end = Math.min(total, Math.max(offset + 2, end + 1));
  }
  const nextOffset = end < total ? end : undefined;
  return {
    text: text.slice(offset, end),
    total,
    offset,
    ...(nextOffset !== undefined && { nextOffset }),
    truncated: nextOffset !== undefined,
  };
}

/** Collapses whitespace so one accessible name can never break the line format. */
export function clean(text: string | undefined): string {
  if (!text) return '';
  const withoutControls = Array.from(text)
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? ' ' : character;
    })
    .join('');
  return withoutControls.replace(/\s+/g, ' ').trim();
}

/** The subset of Chromium's AXNode this module reads; a test can build one without CDP. */
export interface AxNodeLike {
  nodeId: string;
  parentId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  properties?: { name?: string; value?: { value?: unknown } }[];
  backendDOMNodeId?: number;
}

function lineFor(node: {
  role: string;
  name?: string;
  value?: string;
  interactive?: boolean;
  heading?: boolean;
  level?: number;
  states?: string[];
  ref?: string;
}): string {
  const parts = [displayRole(node.role)];
  if (node.name) parts.push(quote(node.name));
  if (node.heading && node.level !== undefined) parts.push(`[level=${node.level}]`);
  if (node.value !== undefined && node.value !== '' && node.value !== node.name) {
    parts.push(`value=${quote(truncate(node.value, MAX_LINE_CHARS))}`);
  }
  if (node.states?.length) parts.push(`(${node.states.join(', ')})`);
  return `- ${truncate(parts.join(' '), MAX_LINE_CHARS)}${node.ref ? ` @${node.ref}` : ''}`;
}

/** Chromium's leaf text role is `StaticText`; the model reads it as `text`. */
function displayRole(role: string): string {
  return role === 'StaticText' ? 'text' : role;
}

function matchesQuery(node: BrowserSnapshotNode, query: SnapshotQuery): boolean {
  const name = node.name ?? '';
  const role = displayRole(node.role);
  if (query.name !== undefined) {
    if (
      query.exact ? name.toLowerCase() !== query.name.toLowerCase() : !includes(name, query.name)
    ) {
      return false;
    }
  }
  if (query.role !== undefined) {
    if (
      query.exact ? role.toLowerCase() !== query.role.toLowerCase() : !includes(role, query.role)
    ) {
      return false;
    }
  }
  return true;
}

function includes(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

function propertyNumber(node: AxNodeLike, name: string): number | undefined {
  const property = node.properties?.find((entry) => entry.name === name);
  return typeof property?.value?.value === 'number' ? property.value.value : undefined;
}

function statesOf(node: AxNodeLike): string[] {
  const states: string[] = [];
  for (const property of node.properties ?? []) {
    if (!property.name || !SHOWN_STATES.has(property.name)) continue;
    const value = property.value?.value;
    if (value === true) states.push(property.name);
    else if (value === 'mixed') states.push(`${property.name}=mixed`);
  }
  return states;
}

function boxInViewport(box: SnapshotBox, viewport: SnapshotViewport): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.x < viewport.width &&
    box.x + box.width > 0 &&
    box.y < viewport.scrollY + viewport.height &&
    box.y + box.height > viewport.scrollY
  );
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function quote(text: string): string {
  return `"${truncate(text, MAX_LINE_CHARS).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
