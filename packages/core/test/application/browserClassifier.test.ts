import { describe, expect, it } from 'vitest';
import {
  BrowserEffectClassifier,
  describeTarget,
  isCommittingKey,
  sameSite,
} from '../../src/application/browser/BrowserEffectClassifier.js';
import type { BrowserStep, BrowserTargetInfo } from '../../src/ports/SandboxDriver.js';

const classifier = new BrowserEffectClassifier();

const target = (overrides: Partial<BrowserTargetInfo> = {}): BrowserTargetInfo => ({
  url: 'https://shop.example/checkout',
  title: 'Checkout',
  role: 'button',
  name: 'Place order',
  cookieBanner: false,
  payment: false,
  ...overrides,
});

const click = (ref = 'e19'): BrowserStep => ({ kind: 'click', ref });

describe('BrowserEffectClassifier (F09, S59)', () => {
  it('treats filling, selecting, checking and uploading as local writes', () => {
    for (const step of [
      { kind: 'type', ref: 'e12', text: 'x' },
      { kind: 'select', ref: 'e13', option: 'France' },
      { kind: 'check', ref: 'e14' },
      { kind: 'upload', ref: 'e15', path: 'notes/cv.pdf' },
    ] satisfies BrowserStep[]) {
      expect(classifier.classify({ step }).effect).toBe('write_local');
    }
  });

  it('treats Tab and the arrows as local writes, and Enter as committing', () => {
    expect(classifier.classify({ step: { kind: 'press', key: 'Tab' } }).effect).toBe('write_local');
    expect(classifier.classify({ step: { kind: 'press', key: 'ArrowDown' } }).effect).toBe(
      'write_local',
    );
    expect(isCommittingKey('Enter')).toBe(true);
    expect(isCommittingKey('Control+Enter')).toBe(true);
    expect(isCommittingKey('Space')).toBe(true);
    expect(isCommittingKey('Tab')).toBe(false);
  });

  it('reads a same-site GET link', () => {
    const result = classifier.classify({
      step: click(),
      target: target({
        role: 'link',
        name: 'Opening hours',
        href: 'https://shop.example/hours',
        form: undefined,
      }),
    });
    expect(result.effect).toBe('read');
    expect(result.target).toContain('link "Opening hours"');
    expect(result.target).toContain('shop.example/hours');
  });

  it('treats a link to another site as external', () => {
    expect(
      classifier.classify({
        step: click(),
        target: target({
          role: 'link',
          name: 'Partner',
          href: 'https://other.example/offer',
          form: undefined,
        }),
      }).effect,
    ).toBe('external');
  });

  it('reads a GET form, the shape of a search', () => {
    const result = classifier.classify({
      step: click(),
      target: target({
        role: 'button',
        name: 'Search the catalogue',
        form: { method: 'get', action: 'https://shop.example/search' },
      }),
    });
    expect(result.effect).toBe('read');
    expect(result.target).toContain('submits GET to shop.example/search');
  });

  it('treats a POST form as external and names the method and target', () => {
    const result = classifier.classify({
      step: click(),
      target: target({ form: { method: 'post', action: 'https://shop.example/order' } }),
    });
    expect(result.effect).toBe('external');
    expect(result.target).toBe('button "Place order", submits POST to shop.example/order');
  });

  it('reads a cookie-banner choice with no form or committing label', () => {
    expect(
      classifier.classify({
        step: click(),
        target: target({
          name: 'Accept all',
          cookieBanner: true,
          form: undefined,
        }),
      }).effect,
    ).toBe('read');
  });

  it('does not let a consent wrapper downgrade a POST Place order', () => {
    // A checkout often wraps "I consent to the terms" and Place order in one consent div.
    const result = classifier.classify({
      step: click(),
      target: target({
        name: 'Place order',
        cookieBanner: true,
        form: { method: 'post', action: 'https://shop.example/order' },
      }),
    });
    expect(result.effect).toBe('external');
    expect(result.target).toContain('submits POST to shop.example/order');
  });

  it('treats a same-site link with a committing label as external', () => {
    const result = classifier.classify({
      step: click(),
      target: target({
        role: 'link',
        name: 'Delete',
        href: 'https://shop.example/account/delete',
        form: undefined,
      }),
    });
    expect(result.effect).toBe('external');
    expect(result.reason).toContain('names a purchase, send, delete');
  });

  it('treats a payment control as payment whatever its form says', () => {
    expect(
      classifier.classify({
        step: click(),
        target: target({
          name: 'Pay now',
          payment: true,
          form: { method: 'post', action: 'https://shop.example/pay' },
        }),
      }).effect,
    ).toBe('payment');
    expect(
      classifier.classify({
        step: click(),
        target: target({
          name: 'Continue',
          payment: true,
          cookieBanner: true,
          form: { method: 'get', action: 'https://shop.example/search' },
        }),
      }).effect,
    ).toBe('payment');
  });

  it('treats purchase, send, delete, confirm and publish labels as external', () => {
    for (const name of [
      'Place order',
      'Purchase',
      'Send message',
      'Delete account',
      'Confirm',
      'Publish post',
      'Buy now',
      'Pay the invoice',
    ]) {
      const result = classifier.classify({
        step: click(),
        target: target({ name, form: undefined, href: undefined }),
      });
      expect(result.effect, name).toBe('external');
    }
  });

  it('treats an unknown target as external', () => {
    expect(classifier.classify({ step: click() }).effect).toBe('external');
    expect(
      classifier.classify({
        step: click(),
        target: target({ name: undefined, form: undefined, href: undefined }),
      }).effect,
    ).toBe('external');
  });

  it('classifies a dialog by its answer: accepting can commit, dismissing does not', () => {
    expect(classifier.classify({ step: { kind: 'dialog', accept: true } }).effect).toBe('external');
    expect(classifier.classify({ step: { kind: 'dialog', accept: false } }).effect).toBe('read');
  });

  it('never puts page text in a description, only the target and its form', () => {
    const described = describeTarget(
      target({
        name: 'Place order',
        form: { method: 'post', action: 'https://shop.example/order' },
      }),
    );
    expect(described).toBe('button "Place order", submits POST to shop.example/order');
    expect(described).not.toContain('Your order');
  });

  it('compares origins, and never calls a data: or about: page same-site', () => {
    expect(sameSite('https://shop.example/a', 'https://shop.example/b')).toBe(true);
    expect(sameSite('https://shop.example/a', 'http://shop.example/b')).toBe(false);
    expect(sameSite('https://shop.example/a', 'https://other.example/b')).toBe(false);
    expect(sameSite('data:text/html,<p>x</p>', 'data:text/html,<p>y</p>')).toBe(false);
    expect(sameSite('about:blank', 'about:blank')).toBe(false);
  });
});
