import type { Authority } from './Authority.js';

/** Why the verifier refused a quote; the message is what the owner reads (#48). */
export type QuoteRefusal = 'missing' | 'not_found' | 'too_short' | 'negated';

/** The outcome of checking one quote against the authority the judge was shown (F11, S35, #48). */
export type QuoteCheck =
  | {
      /** The quote is the owner's words and can authorise the action. */
      ok: true;
      /** The quote, trimmed. */
      quote: string;
      /** The owner sentence or clause the quote was cut from, for the receipt. */
      source: string;
    }
  | {
      /** The quote does not authorise the action. */
      ok: false;
      /** What was wrong with it. */
      reason: QuoteRefusal;
      /** The refusal in words the owner can read, used as the ask reason. */
      message: string;
    };

/**
 * Confirms that the quote a judge allowed with really appears in the authority it was shown, and that
 * it can stand for the request (F11, S35, #48). A made-up or paraphrased quote fails, and so does one
 * that spans two messages: the owner must have said this, in one place.
 *
 * A substring is not enough: "don't email Bob about the invoice" contains "email Bob about the
 * invoice". So a quote must be a whole sentence or clause, or at least {@link minWords} words, and the
 * words before it in its own clause must not negate it. Anything doubtful refuses, so the owner is
 * asked instead of the action running.
 */
export class QuoteVerifier {
  /** `minChars` rejects an empty quote; `minWords` is the shortest mid-sentence quote accepted. */
  constructor(
    /** The shortest quote accepted, in characters; three by default. */
    private readonly minChars = 3,
    /** How many words a quote needs when it is not a whole sentence; three by default. */
    private readonly minWords = 3,
  ) {}

  /**
   * Checks the trimmed quote against one owner message or instruction, and returns the sentence it
   * came from so the receipt can show the context.
   */
  check(quote: string | undefined, authority: Authority): QuoteCheck {
    const candidate = quote?.trim();
    if (!candidate || candidate.length < this.minChars) {
      return refusal('missing', 'The trust judgement quoted nothing, so the owner is asked.');
    }
    const sources = [...authority.words, ...(authority.instruction ? [authority.instruction] : [])];
    let negated = false;
    let tooShort = false;
    for (const words of sources) {
      for (let at = words.indexOf(candidate); at !== -1; at = words.indexOf(candidate, at + 1)) {
        const clauseStart = clauseStartBefore(words, at);
        const clauseEnd = clauseEndAfter(words, at + candidate.length);
        if (negates(words.slice(clauseStart, at))) {
          negated = true;
          continue;
        }
        if (
          !isWholeClause(words, clauseStart, at, clauseEnd, candidate) &&
          !longEnough(candidate, this.minWords)
        ) {
          tooShort = true;
          continue;
        }
        return {
          ok: true,
          quote: candidate,
          source: sourceSentence(words, clauseStart, clauseEnd),
        };
      }
    }
    if (negated) {
      return refusal(
        'negated',
        'The quote the trust judgement allowed with comes from words that forbid the action, so the owner is asked.',
      );
    }
    if (tooShort) {
      return refusal(
        'too_short',
        'The quote the trust judgement allowed with is too short to stand for the request, so the owner is asked.',
      );
    }
    // No occurrence passed, so the refusal names the most specific problem.
    return refusal(
      'not_found',
      "The quote the trust judgement allowed with is not the owner's words, so the owner is asked.",
    );
  }
}

function refusal(reason: QuoteRefusal, message: string): QuoteCheck {
  return { ok: false, reason, message };
}

/** Sentence and clause endings; a colon stays inside the clause, so "Stop: email" is one clause. */
const BOUNDARY = /[.!?;\n]/;

/** Where the clause holding `at` starts: just after the last boundary before it. */
function clauseStartBefore(words: string, at: number): number {
  for (let i = at - 1; i >= 0; i--) if (BOUNDARY.test(words[i]!)) return i + 1;
  return 0;
}

/** Where the clause holding the quote ends: the index of its boundary, or the end of the text. */
function clauseEndAfter(words: string, from: number): number {
  for (let i = from; i < words.length; i++) if (BOUNDARY.test(words[i]!)) return i + 1;
  return words.length;
}

/** The quote, with its sentence's leading and trailing punctuation, as the receipt shows it. */
function sourceSentence(words: string, start: number, end: number): string {
  return words.slice(start, end).trim();
}

/** True when nothing but spaces sits before or after the quote inside its clause. */
function isWholeClause(
  words: string,
  start: number,
  at: number,
  end: number,
  candidate: string,
): boolean {
  return (
    words.slice(start, at).trim() === '' &&
    words.slice(at + candidate.length, end).replace(/[.!?;\s]+$/, '') === ''
  );
}

/** The owner's words before the quote must not negate or forbid it (#48). */
const NEGATION =
  /\b(?:do not|don'?t|does not|doesn'?t|did not|didn'?t|can'?t|cannot|never|no|not|stop|avoid|without)\b/i;

function negates(preceding: string): boolean {
  // Normalise typographic apostrophes so "don’t" is caught like "don't".
  return NEGATION.test(preceding.replace(/[‘’]/g, "'"));
}

/** True when the quote has at least `minWords` words, so a fragment cannot authorise much. */
function longEnough(candidate: string, minWords: number): boolean {
  return candidate.split(/\s+/).filter(Boolean).length >= minWords;
}
