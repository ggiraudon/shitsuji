import { ShitsujiError } from '../../domain/errors.js';
import type { DesktopControlMode } from '../../ports/DesktopControl.js';

/**
 * The refusal a browser step gets when the owner took the browser between steps (S60). A tool turns
 * it into a normal `isError` result and stops its batch; it is not retried.
 */
export class BrowserOwnerControlError extends ShitsujiError {
  /** The subclass name, as `Error.name` and `toJSON` report it. */
  override readonly name = 'BrowserOwnerControlError';
  constructor() {
    super(
      'browser_owner_control',
      'The owner has control of the browser, so the agent stopped before its next step. ' +
        'Wait for the owner to give it back.',
    );
  }
}

/**
 * The write barrier every browser tool and batch goes through before it changes the page (F09,
 * S60). The browser tools arrive in S58/S59; when they do, every committing step calls
 * `beforeStep()` (or runs through `step()`), and a batch stops at the next step after a takeover
 * instead of finishing with the owner on the page. Reads (a snapshot or a screenshot) do not need
 * the barrier.
 *
 * The mode is read on every call, never cached, because Take control can land between two steps of
 * the same tool call.
 */
export class BrowserStepBarrier {
  constructor(
    /** Reads the current control mode; `SandboxService.desktopMode` is the real one. */
    private readonly mode: () => DesktopControlMode,
  ) {}

  /** True while the agent may write to the browser. */
  get agentMayWrite(): boolean {
    return this.mode() === 'agent';
  }

  /** Throws `BrowserOwnerControlError` when the owner has the browser. */
  beforeStep(): void {
    if (!this.agentMayWrite) throw new BrowserOwnerControlError();
  }

  /** Checks the barrier, then runs one step; a refused step never calls `work`. */
  async step<T>(work: () => Promise<T>): Promise<T> {
    this.beforeStep();
    return work();
  }
}
