import { describe, expect, it } from 'vitest';
import {
  BROWSER_SNAPSHOT_BUDGET,
  browserBackReplySchema,
  browserFindReplySchema,
  browserFindRequestSchema,
  browserNavigateRequestSchema,
  browserOpenRequestSchema,
  browserReadReplySchema,
  browserSnapshotReplySchema,
  browserSnapshotRequestSchema,
  SANDBOX_ROUTES,
} from '../src/index.js';

describe('the browser protocol (F09, S57)', () => {
  it('navigates only to the web, an inert data page or about:blank', () => {
    const url = (value: string) =>
      browserNavigateRequestSchema.safeParse({ sessionId: 's1', url: value }).success;

    expect(url('https://example.com/hours')).toBe(true);
    expect(url('http://127.0.0.1:8080/page')).toBe(true);
    expect(url('data:text/html,<title>fixture</title>')).toBe(true);
    expect(url('about:blank')).toBe(true);

    expect(url('file:///run/sandbox/token')).toBe(false);
    expect(url('file:///data/browser-profiles/other-session/Cookies')).toBe(false);
    expect(url('chrome://settings')).toBe(false);
    expect(url('view-source:https://example.com')).toBe(false);
    expect(url('javascript:alert(1)')).toBe(false);
    expect(url('not a url')).toBe(false);
  });

  it('refuses a session or profile named like a folder', () => {
    expect(browserOpenRequestSchema.safeParse({ sessionId: 's1', profile: '..' }).success).toBe(
      false,
    );
    expect(browserOpenRequestSchema.safeParse({ sessionId: '..' }).success).toBe(false);
    expect(browserOpenRequestSchema.safeParse({ sessionId: 's1', profile: 'work' }).success).toBe(
      true,
    );
  });
});

describe('reading pages (F09, S58)', () => {
  it('pages a snapshot by offset and a registered snapshot id', () => {
    expect(browserSnapshotRequestSchema.parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' });
    expect(
      browserSnapshotRequestSchema.parse({ sessionId: 's1', offset: 40, snapshot: 's12' }),
    ).toEqual({ sessionId: 's1', offset: 40, snapshot: 's12' });
    expect(browserSnapshotRequestSchema.safeParse({ sessionId: 's1', offset: -1 }).success).toBe(
      false,
    );
    expect(
      browserSnapshotRequestSchema.safeParse({ sessionId: 's1', snapshot: 'e12' }).success,
    ).toBe(false);
  });

  it('accepts a snapshot page with refs, paging and the interactive count', () => {
    const reply = {
      url: 'https://example.com/',
      title: 'Example',
      snapshot: 's12',
      revision: 3,
      lines: ['- heading "Hello"', '- link "More" @e2'],
      total: 40,
      interactive: 7,
      offset: 0,
      nextOffset: 24,
      truncated: true,
    };
    expect(browserSnapshotReplySchema.parse(reply)).toEqual(reply);
    expect(browserSnapshotReplySchema.safeParse({ ...reply, lines: [1] }).success).toBe(false);
    expect(browserSnapshotReplySchema.safeParse({ ...reply, snapshot: 'x' }).success).toBe(false);
    expect(BROWSER_SNAPSHOT_BUDGET).toBe(24_000);
  });

  it('pages visible text by character offset, without refs', () => {
    const reply = {
      url: 'https://example.com/',
      title: 'Example',
      text: 'Opening hours: 9-17.',
      total: 60_000,
      offset: 0,
      nextOffset: 21,
      truncated: true,
    };
    expect(browserReadReplySchema.parse(reply)).toEqual(reply);
    expect(
      browserReadReplySchema.parse({ ...reply, truncated: false, nextOffset: undefined }),
    ).toMatchObject({ truncated: false });
  });

  it('requires a name or a role to find, and returns refs', () => {
    expect(browserFindRequestSchema.safeParse({ sessionId: 's1' }).success).toBe(false);
    expect(browserFindRequestSchema.safeParse({ sessionId: 's1', name: 'Hours' }).success).toBe(
      true,
    );
    const reply = {
      url: 'https://example.com/',
      title: 'Example',
      snapshot: 's12',
      revision: 3,
      lines: ['- button "Search" @e4'],
      total: 1,
      truncated: false,
    };
    expect(browserFindReplySchema.parse(reply)).toEqual(reply);
  });

  it('reports whether back actually moved', () => {
    const reply = { url: 'https://example.com/a', title: 'A', revision: 4, wentBack: true };
    expect(browserBackReplySchema.parse(reply)).toEqual(reply);
    expect(browserBackReplySchema.safeParse({ ...reply, wentBack: undefined }).success).toBe(false);
  });

  it('serves the reading routes', () => {
    expect(SANDBOX_ROUTES.browserSnapshot).toBe('/browser/snapshot');
    expect(SANDBOX_ROUTES.browserRead).toBe('/browser/read');
    expect(SANDBOX_ROUTES.browserFind).toBe('/browser/find');
    expect(SANDBOX_ROUTES.browserBack).toBe('/browser/back');
  });
});
