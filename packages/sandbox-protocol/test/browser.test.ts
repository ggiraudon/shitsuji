import { describe, expect, it } from 'vitest';
import { browserNavigateRequestSchema, browserOpenRequestSchema } from '../src/index.js';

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
