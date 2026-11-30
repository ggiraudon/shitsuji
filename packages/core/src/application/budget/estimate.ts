import type { ModelCatalog } from '../models/ModelCatalog.js';
import type { ModelRequest } from '../../ports/ModelProvider.js';
import type { Money } from '../../domain/model/Money.js';

/** Characters per token assumed when estimating: deliberately low, so the estimate is generous. */
const CHARACTERS_PER_TOKEN = 3;

/**
 * Tokens reserved for one image. Pixels, not bytes, are what a provider bills, so this is the
 * documented ceiling for a single image (about 1,600 at Anthropic's 1,568 px limit) rather than a
 * figure derived from the base64 payload. Screenshots are already capped at 1,280 px on the long side
 * (`DESKTOP_MAX_LONG_SIDE`), so this over-reserves them too.
 */
const IMAGE_TOKENS = 1_600;

/**
 * A conservative maximum for one model request: every character of the prompt, tool schemas and
 * tool-call arguments at three characters per token, a fixed allowance per image, plus the output the
 * request allows (twice for a reasoning model that may bill thinking separately). The usage row
 * replaces it with the real cost once the request completes (F22, S27).
 */
export function estimateRequestCost(
  catalog: ModelCatalog,
  ref: string,
  request: ModelRequest,
): Money | undefined {
  const info = catalog.get(ref);
  if (!info?.price) return undefined;
  const inputTokens = promptTokens(request);
  const replyTokens = request.maxOutputTokens ?? info.maxOutput ?? 4096;
  // Some providers bill a reasoning model's thinking outside the reply budget. Nothing in the request
  // bounds that chain of thought, so reserve a second reply budget when the model advertises
  // reasoning (and the request did not switch it off). DeepSeek counts thinking inside max_tokens, so
  // this over-reserves there: the safe direction for a hold.
  const reasoning =
    request.reasoning !== 'off' && info.capabilities?.has('reasoning') === true ? replyTokens : 0;
  const outputTokens = replyTokens + reasoning;
  return catalog.cost(ref, { inputTokens, outputTokens });
}

function promptTokens(request: ModelRequest): number {
  let chars = request.system?.length ?? 0;
  let images = 0;
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === 'text') chars += part.text.length;
      else if (part.type === 'tool_result') {
        chars += part.content.length;
        images += part.images?.length ?? 0;
      } else if (part.type === 'tool_call') {
        chars += part.call.name.length + JSON.stringify(part.call.arguments).length;
      } else if (part.type === 'image') images += 1;
    }
  }
  if (request.tools?.length) chars += JSON.stringify(request.tools).length;
  return Math.ceil(chars / CHARACTERS_PER_TOKEN) + images * IMAGE_TOKENS;
}
