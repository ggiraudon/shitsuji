import type { BrowserStep, BrowserTargetInfo } from '../../ports/SandboxDriver.js';
import type { ToolEffect } from '../../ports/Tool.js';

/** What one step's effect is, and the short description a trust card or judge may see. */
export interface BrowserStepClassification {
  /** `read`, `write_local`, `external` or `payment` (F09, S59). */
  effect: ToolEffect;
  /** Why the classifier chose it, for logs and unit tests. */
  reason: string;
  /**
   * A short description of the target for the trust judge ("button \"Place order\", submits POST to
   * shop.example/order"). Built from the element's own label and form, never the page's text.
   */
  target: string;
}

/** A click or Enter label that names something which changes the world. */
const COMMITTING_LABEL =
  /\b(purchase|buy|order|pay|send|delete|remove|confirm|publish|subscribe|unsubscribe|book|reserve|submit)\b/i;

/**
 * Decides what a browser step does before the trust check (F09, S59). The rules are F09's:
 * a same-site GET link, a GET form and a cookie-banner choice are reads; a POST form, a
 * purchase/send/delete/confirm/publish label, or an unknown target is external; a payment form is a
 * payment. Filling, selecting and checking are local writes, and so is pressing Tab or Escape.
 *
 * A click or Enter is classified from `inspectTarget`, never from the page text: the label and the
 * form method and action are all the judge sees.
 */
export class BrowserEffectClassifier {
  /** The effect of one step with the target facts its kind needs. */
  classify(input: { step: BrowserStep; target?: BrowserTargetInfo }): BrowserStepClassification {
    const { step, target } = input;
    if (step.kind === 'type') {
      return writeLocal('typing into a field does not submit it', `text @${step.ref ?? '?'}`);
    }
    if (step.kind === 'select') {
      return writeLocal(
        'choosing an option does not submit the form',
        `select @${step.ref ?? '?'}`,
      );
    }
    if (step.kind === 'check') {
      return writeLocal('ticking a box does not submit the form', `check @${step.ref ?? '?'}`);
    }
    if (step.kind === 'upload') {
      return writeLocal(
        'uploading a file does not submit the form',
        `file input @${step.ref ?? '?'}`,
      );
    }
    if (step.kind === 'press') {
      if (!step.key || !isCommittingKey(step.key)) {
        return writeLocal(
          `pressing ${step.key ?? 'a key'} only changes the form`,
          `key ${step.key ?? '?'}`,
        );
      }
      return this.classifyTarget(`Enter in ${target ? labelOfTarget(target) : 'the page'}`, target);
    }
    if (step.kind === 'click') {
      return this.classifyTarget(
        target ? labelOfTarget(target) : 'an unknown click target',
        target,
      );
    }
    // A dialog: accepting can commit (a confirm, a beforeunload), dismissing only closes it.
    if (step.accept) {
      return {
        effect: 'external',
        reason: 'accepting a dialog can commit the action it asks about',
        target: 'a browser dialog, accepted',
      };
    }
    return {
      effect: 'read',
      reason: 'dismissing a dialog changes nothing outside',
      target: 'a browser dialog, dismissed',
    };
  }

  /** The F09 rules for a click or Enter, given what its target would do. */
  private classifyTarget(
    described: string,
    target: BrowserTargetInfo | undefined,
  ): BrowserStepClassification {
    if (!target) {
      return {
        effect: 'external',
        reason: 'the target could not be inspected, so it is treated as an outside action',
        target: described,
      };
    }
    if (target.payment) {
      return {
        effect: 'payment',
        reason: 'the target is a payment control or inside a payment form',
        target: `${described}, in a payment form`,
      };
    }
    if (target.form && target.form.method.toLowerCase() !== 'get') {
      return {
        effect: 'external',
        reason: 'a POST form changes something on the site',
        target: `${described}, submits ${target.form.method.toUpperCase()} to ${shortUrl(
          target.form.action,
        )}`,
      };
    }
    if (target.name && COMMITTING_LABEL.test(target.name)) {
      return {
        effect: 'external',
        reason: `the label "${target.name}" names a purchase, send, delete, confirm or publish`,
        target: described,
      };
    }
    if (target.cookieBanner) {
      return {
        effect: 'read',
        reason: 'a cookie-banner choice changes nothing outside',
        target: `${described}, in a cookie banner`,
      };
    }
    if (target.form && target.form.method.toLowerCase() === 'get') {
      return {
        effect: 'read',
        reason: 'a GET form submits a search, not a change',
        target: `${described}, submits GET to ${shortUrl(target.form.action)}`,
      };
    }
    if (target.href && sameSite(target.url, target.href)) {
      return {
        effect: 'read',
        reason: 'a same-site GET link only navigates',
        target: `${described}, goes to ${shortUrl(target.href)}`,
      };
    }
    if (target.href) {
      return {
        effect: 'external',
        reason: 'the link leaves the site the owner is on',
        target: `${described}, goes to ${shortUrl(target.href)}`,
      };
    }
    return {
      effect: 'external',
      reason: 'the target does not name a link or form, so it is treated as an outside action',
      target: described,
    };
  }
}

/** True for the keys that can submit a form or activate a control; Tab and arrows cannot. */
export function isCommittingKey(key: string): boolean {
  return key.includes('Enter') || key === 'Space';
}

/** The description a trust card shows for an inspected element. */
export function describeTarget(target: BrowserTargetInfo): string {
  const label = labelOfTarget(target);
  if (target.form) {
    return `${label}, submits ${target.form.method.toUpperCase()} to ${shortUrl(target.form.action)}`;
  }
  if (target.href) return `${label}, goes to ${shortUrl(target.href)}`;
  return label;
}

/** `button "Place order"`: the role and label alone, before any form or link detail. */
function labelOfTarget(target: BrowserTargetInfo): string {
  const label = target.name?.trim() ? ` "${truncate(target.name.trim(), 80)}"` : '';
  return `${target.role}${label}`;
}

/** True when both URLs are http(s) and share an origin; `data:` and `about:` never match. */
export function sameSite(pageUrl: string, other: string): boolean {
  try {
    const page = new URL(pageUrl);
    const url = new URL(other);
    return (
      ['http:', 'https:'].includes(page.protocol) &&
      page.protocol === url.protocol &&
      page.origin === url.origin
    );
  } catch {
    return false;
  }
}

/** `host/path` for a card: no scheme, no query, short enough to read. */
function shortUrl(value: string): string {
  try {
    const url = new URL(value);
    return truncate(`${url.host}${url.pathname}`, 120);
  } catch {
    return truncate(value, 120);
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function writeLocal(reason: string, target: string): BrowserStepClassification {
  return { effect: 'write_local', reason, target };
}
