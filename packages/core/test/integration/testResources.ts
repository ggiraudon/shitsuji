/**
 * Labels and leftover selection for integration-test resources (#162).
 *
 * A killed run's `afterAll` never runs, so its sandbox, gateway, network and volumes stay behind.
 * Every resource carries `shitsuji.test=1`, the owning process id and its start time, and the next
 * run removes only resources whose owner is gone (or that are older than a few hours). That keeps
 * another worktree's run, still going on this host, untouched.
 */

/** Every test resource carries this label; cleanup never touches an unlabelled one. */
export const TEST_LABEL_KEY = 'shitsuji.test';
/** The `label=` filter value `docker ps`/`network ls`/`volume ls` take. */
export const TEST_LABEL = `${TEST_LABEL_KEY}=1`;
/** The process that created the resource; `process.kill(pid, 0)` says whether it still exists. */
export const PID_LABEL = 'shitsuji.test.pid';
/** ISO start time, so a resource with no usable pid can still be aged out. */
export const STARTED_LABEL = 'shitsuji.test.started';

/** A resource older than this is removed even if its pid looks alive (pid reuse, a hung run). */
export const MAX_AGE_MS = 6 * 60 * 60_000;

/** What the stale check needs; injected so the rule is testable without Docker. */
export interface StaleCheck {
  /** Whether a process id exists on this host. */
  isAlive: (pid: number) => boolean;
  /** The current time, in milliseconds. */
  now: number;
  /** How old a resource may be before it is removed regardless of its pid. */
  maxAgeMs?: number;
}

/** The label map for a resource created by this run, or by the given process id. */
export function testLabels(pid = process.pid, started = new Date()): Record<string, string> {
  return {
    [TEST_LABEL_KEY]: '1',
    [PID_LABEL]: String(pid),
    [STARTED_LABEL]: started.toISOString(),
  };
}

/** The same labels as repeated `--label key=value` arguments for `docker run/create`. */
export function testLabelFlags(pid = process.pid, started = new Date()): string[] {
  return Object.entries(testLabels(pid, started)).flatMap(([key, value]) => [
    '--label',
    `${key}=${value}`,
  ]);
}

/**
 * Whether a labelled resource may be removed. Not ours when the test label is missing; kept while
 * its owner process is alive; removed when the owner is gone, the labels predate the pid scheme, or
 * it is older than the age limit.
 */
export function isStaleTestResource(
  labels: Record<string, string | undefined>,
  check: StaleCheck,
): boolean {
  if (labels[TEST_LABEL_KEY] !== '1') return false;
  const maxAge = check.maxAgeMs ?? MAX_AGE_MS;
  const started = labels[STARTED_LABEL] ? Date.parse(labels[STARTED_LABEL]!) : Number.NaN;
  if (!Number.isNaN(started) && check.now - started > maxAge) return true;
  const pid = Number(labels[PID_LABEL]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  return !check.isAlive(pid);
}

/** `process.kill(pid, 0)`: false only when the process is gone (EPERM means it exists). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
