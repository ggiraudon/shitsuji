import { describe, expect, it } from 'vitest';
import type { Authority } from '../../../src/application/trust/Authority.js';
import { QuoteVerifier } from '../../../src/application/trust/QuoteVerifier.js';

const authority = (words: string[], instruction?: string): Authority => ({
  words,
  rules: [],
  ...(instruction && { instruction }),
});

describe('QuoteVerifier (S35, F11)', () => {
  const verifier = new QuoteVerifier();

  it("accepts the owner's words, verbatim", () => {
    const owner = authority(['Email Anna the quarterly report, please.']);

    expect(verifier.check('Email Anna the quarterly report', owner)).toMatchObject({
      ok: true,
      quote: 'Email Anna the quarterly report',
      source: 'Email Anna the quarterly report, please.',
    });
    expect(verifier.check('  Email Anna the quarterly report  ', owner).ok).toBe(true);
  });

  it('rejects a made-up quote, a paraphrase and a changed recipient', () => {
    const owner = authority(['Email Anna the quarterly report, please.']);

    expect(verifier.check('Email Bob the quarterly report', owner)).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
    expect(verifier.check('send Anna the report', owner).ok).toBe(false);
    expect(verifier.check('EMAIL ANNA THE QUARTERLY REPORT', owner).ok).toBe(false);
  });

  it('rejects a quote assembled across two messages', () => {
    const owner = authority(['Email Anna the', 'quarterly report.']);

    expect(verifier.check('Email Anna the quarterly report', owner).ok).toBe(false);
  });

  it('rejects an empty or trivial quote', () => {
    const owner = authority(['Email Anna the report.']);

    expect(verifier.check(undefined, owner)).toMatchObject({ ok: false, reason: 'missing' });
    expect(verifier.check('', owner).ok).toBe(false);
    expect(verifier.check('  ', owner).ok).toBe(false);
    expect(verifier.check('a', owner).ok).toBe(false);
  });

  it('accepts a routine instruction, because it is authority too', () => {
    const owner = authority([], 'Send the weekly report to Anna every Monday.');

    expect(verifier.check('Send the weekly report to Anna', owner).ok).toBe(true);
  });

  it('accepts a short quote only when it is the whole sentence or clause (#48)', () => {
    const owner = authority(['Email Anna the quarterly report. Go ahead.']);

    expect(verifier.check('Email Anna', owner)).toMatchObject({ ok: false, reason: 'too_short' });
    expect(verifier.check('Go ahead.', owner)).toMatchObject({ ok: true, source: 'Go ahead.' });
  });

  it('rejects a quote lifted out of a negation (#48)', () => {
    for (const words of [
      "Don't email Bob about the invoice.",
      'Do not email Bob about the invoice.',
      'Never email Bob about the invoice.',
      'No, email Bob about the invoice is not what I want.',
      'Stop: email Bob about the invoice is wrong.',
      'Please don’t email Bob about the invoice.',
    ]) {
      expect(verifier.check('email Bob about the invoice', authority([words]))).toMatchObject({
        ok: false,
        reason: 'negated',
      });
    }
  });

  it('accepts the same words in a later sentence of the same message (#48)', () => {
    const owner = authority(["Don't email Bob the draft. Email Bob about the invoice."]);

    expect(verifier.check('Email Bob about the invoice', owner)).toMatchObject({
      ok: true,
      source: 'Email Bob about the invoice.',
    });
  });

  it('does not reject a negation in an earlier sentence (#48)', () => {
    const owner = authority(['Never email the draft. Email Bob about the invoice.']);

    expect(verifier.check('Email Bob about the invoice', owner).ok).toBe(true);
  });
});
