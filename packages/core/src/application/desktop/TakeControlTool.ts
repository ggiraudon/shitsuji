import { z } from 'zod/v4';
import { asId, type SessionId, type TurnId } from '../../domain/model/ids.js';
import type { TakeControlPort, TakeoverSubject } from '../../ports/DesktopControl.js';
import {
  BaseTool,
  type Tool,
  type ToolContext,
  type ToolEffect,
  type ToolOutput,
} from '../../ports/Tool.js';

const schema = z
  .object({
    /** Why the agent needs control; shown to the owner as the agent's own words. */
    reason: z.string().min(1).max(1_000),
  })
  .strict();

type Args = z.infer<typeof schema>;

/** How one takeover tool introduces itself and which part of the screen it asks for. */
export interface TakeoverToolOptions {
  /** The dotted tool name, e.g. `computer.request_takeover`. */
  name: string;
  /** What the owner takes over; also the word in the question and in the tool's result. */
  subject: TakeoverSubject;
  /** What the model reads, so it knows when to ask. */
  description: string;
}

/** The desktop's takeover request; registered only when composition set the control service (S55). */
export const DESKTOP_TAKEOVER: TakeoverToolOptions = {
  name: 'computer.request_takeover',
  subject: 'desktop',
  description:
    'Ask the owner to take control of the desktop when you are stuck (a CAPTCHA, a sign-in or an ' +
    'ambiguous screen). The turn pauses until they give the desktop back.',
};

/**
 * `computer.request_takeover` (S55): asks the owner for the desktop. The control service enters
 * owner mode and returns the question; the runner pauses this turn with it, so the owner's channel
 * gets the reason and the viewer link. The turn resumes on Give back, expiry or a restart.
 *
 * `browser.request_takeover` (S60) uses the same tool with a browser subject: the owner sees the
 * browser in the same viewer, and the resumed turn is told that the page may have changed.
 */
export class RequestTakeoverTool extends BaseTool<typeof schema> {
  readonly name: string;
  readonly description: string;
  readonly input = schema;
  override readonly target = 'desktop' as const;
  readonly effect: ToolEffect = 'write_local';

  constructor(
    /** The control service the request goes through; it enters owner mode or refuses. */
    private readonly control: TakeControlPort,
    /** The tool's name and subject; the default is the desktop. */
    private readonly options: TakeoverToolOptions = DESKTOP_TAKEOVER,
  ) {
    super();
    this.name = options.name;
    this.description = options.description;
  }

  async run(args: Args, ctx: ToolContext): Promise<ToolOutput> {
    const answer = await this.control.requestByAgent({
      sessionId: asId<SessionId>(ctx.sessionId),
      turnId: asId<TurnId>(ctx.turnId),
      reason: args.reason,
      subject: this.options.subject,
    });
    if (!answer.ok || !answer.question) {
      return { content: answer.message, isError: true };
    }
    if (!ctx.requestPause) {
      // Without a runner that can pause, owner mode would strand the desktop; give it straight back.
      this.control.abandonAgentRequest();
      return {
        content:
          'Take control needs a running turn that can pause, and this run cannot; the ' +
          `${this.options.subject} stays with the agent.`,
        isError: true,
      };
    }
    ctx.requestPause(answer.question);
    return {
      content: answer.message,
      data: {
        action: 'request_takeover',
        reason: args.reason,
        mode: 'owner',
        subject: this.options.subject,
      },
    };
  }
}

/** The desktop's takeover tools, kept as a list for the sandbox's standard-tool builder. */
export function takeControlTools(control: TakeControlPort): Tool[] {
  return [new RequestTakeoverTool(control)];
}
