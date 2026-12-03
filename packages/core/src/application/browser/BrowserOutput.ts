import type { BrowserPageChange, BrowserPageSnapshot } from '../../ports/SandboxDriver.js';
import type { ToolOutput } from '../../ports/Tool.js';

/** One budgeted snapshot page as the model reads it (S58): header, lines, next offset. */
export function formatSnapshot(snapshot: BrowserPageSnapshot): string {
  const range =
    snapshot.lines.length === 0
      ? `no lines at offset ${snapshot.offset} (${snapshot.total} total)`
      : `showing lines ${snapshot.offset + 1}–${snapshot.offset + snapshot.lines.length} of ${snapshot.total}`;
  const header = [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title}`,
    `snapshot ${snapshot.snapshot} — ${snapshot.interactive} interactive element` +
      `${snapshot.interactive === 1 ? '' : 's'}, ${range}`,
  ];
  if (snapshot.lines.length === 0) header.push('(The page has no readable elements or text.)');
  const more =
    snapshot.nextOffset !== undefined
      ? `More: browser.snapshot({ offset: ${snapshot.nextOffset}, snapshot: "${snapshot.snapshot}" })`
      : undefined;
  return [...header, ...snapshot.lines, ...(more ? [more] : [])].join('\n');
}

/**
 * The answer to an action (F09, S58/S59): one short status per step that ran, then only what
 * changed — URL, title, a dialog, the focused element, or a few added/removed/renamed elements. The
 * full body follows only when the daemon replaced the snapshot. Nothing else is sent.
 */
export function formatChange(change: BrowserPageChange, statuses: readonly string[]): string {
  const lines = [...statuses];
  if (change.url) lines.push(`URL: ${change.url}`);
  if (change.title) lines.push(`Title: ${change.title}`);
  if (change.dialog) {
    lines.push(
      `Dialog: ${change.dialog.type} — ${short(change.dialog.text)}. Answer it with ` +
        'browser.dialog({ accept: true }) or browser.dialog({ accept: false }).',
    );
  }
  if (change.focused) {
    const name = change.focused.name ? ` "${change.focused.name}"` : '';
    const ref = change.focused.ref ? ` @${change.focused.ref}` : '';
    lines.push(`Focus: ${change.focused.role}${name}${ref}.`);
  }
  for (const line of change.added) lines.push(`+ ${line}`);
  for (const line of change.removed) lines.push(`- ${line}`);
  for (const line of change.changed) lines.push(`~ ${line}`);
  if (change.snapshot) {
    lines.push(formatSnapshot(change.snapshot));
    lines.push(
      'The previous snapshot is superseded; these refs are the current ones. Do not re-snapshot ' +
        'just to confirm the action.',
    );
  } else if (
    !change.url &&
    !change.title &&
    !change.dialog &&
    !change.focused &&
    change.added.length === 0 &&
    change.removed.length === 0 &&
    change.changed.length === 0
  ) {
    lines.push('No visible change.');
  }
  return lines.join('\n');
}

/** A step in a few words for a refusal: `click @e19`. */
export function describeStep(step: { kind: string; ref?: string; key?: string }): string {
  if (step.kind === 'press') return `press ${step.key ?? 'a key'}`;
  if (step.kind === 'dialog') return 'a dialog answer';
  return `${step.kind}${step.ref ? ` @${step.ref}` : ''}`;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every browser tool error is two lines: what failed, then the remedy (#151 pattern). */
export function browserError(what: string, error: unknown, url?: string): ToolOutput {
  const detail = messageOf(error);
  const remedy = /stale, take a new snapshot|take a new snapshot/i.test(detail)
    ? 'take a new snapshot and use the refs and offset it reports.'
    : /refused|must be http|not available/i.test(detail)
      ? 'use an absolute http(s) or data: URL, or check that the sandbox has a browser.'
      : 'try browser.navigate again, then browser.read or browser.snapshot.';
  return {
    content: `${what}: ${detail}${url ? ` (${url})` : ''}\nRemedy: ${remedy}`,
    isError: true,
  };
}

/** An error with a remedy, for a tool-level refusal such as a stopped batch. */
export function errorWithRemedy(what: string, remedy: string): ToolOutput {
  const sentence = (text: string) => (text.trimEnd().endsWith('.') ? text.trimEnd() : `${text}.`);
  return { content: `${sentence(what)}\nRemedy: ${sentence(remedy)}`, isError: true };
}

function short(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= 200 ? clean : `${clean.slice(0, 199)}…`;
}
