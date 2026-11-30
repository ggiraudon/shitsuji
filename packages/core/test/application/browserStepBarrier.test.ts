import { describe, expect, it } from 'vitest';
import {
  BrowserOwnerControlError,
  BrowserStepBarrier,
} from '../../src/application/browser/BrowserStepBarrier.js';
import type { DesktopControlMode } from '../../src/ports/DesktopControl.js';

describe('the browser write barrier (S60)', () => {
  it('stops a batch before the step that follows a takeover', async () => {
    let mode: DesktopControlMode = 'agent';
    const barrier = new BrowserStepBarrier(() => mode);
    const ran: string[] = [];

    for (const step of ['one', 'two', 'three']) {
      try {
        await barrier.step(async () => {
          ran.push(step);
        });
      } catch (error) {
        expect(error).toBeInstanceOf(BrowserOwnerControlError);
        expect((error as Error).message).toContain('owner has control of the browser');
        break;
      }
      // Take control after the first step, as the owner pressing Take control would.
      if (step === 'one') mode = 'owner';
    }

    expect(ran).toEqual(['one']);
  });

  it('runs every step while the agent has the browser', async () => {
    let mode: DesktopControlMode = 'agent';
    const barrier = new BrowserStepBarrier(() => mode);
    const ran: string[] = [];

    for (const step of ['one', 'two']) {
      await barrier.step(async () => {
        ran.push(step);
      });
    }

    expect(ran).toEqual(['one', 'two']);
    expect(barrier.agentMayWrite).toBe(true);
    mode = 'owner';
    expect(barrier.agentMayWrite).toBe(false);
  });

  it('never runs a step when the owner already has the browser', async () => {
    const barrier = new BrowserStepBarrier(() => 'owner');
    let ran = false;

    expect(() => barrier.beforeStep()).toThrow(BrowserOwnerControlError);
    await expect(
      barrier.step(async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(BrowserOwnerControlError);
    expect(ran).toBe(false);
  });
});
