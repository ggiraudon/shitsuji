import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecEvent } from '@shitsuji/sandbox-protocol';
import { ExecSupervisor, setprivCommand } from '../src/exec.js';
import { SandboxPaths } from '../src/paths.js';
import { removeTempDir } from './tempDir.js';

let base: string;
let supervisor: ExecSupervisor;

const NODE = process.execPath;
const argv = (script: string, ...args: string[]) => [NODE, '-e', script, ...args];

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-exec-'));
  const paths = new SandboxPaths({
    workspace: { dir: path.join(base, 'workspace') },
    handoff: { dir: path.join(base, 'handoff'), readOnly: true },
  });
  await paths.start();
  supervisor = new ExecSupervisor(paths, {
    maxTimeoutMs: 60_000,
    maxOutputBytes: 1_000,
    killGraceMs: 500,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/agent',
      LANG: 'C.UTF-8',
      USER: 'agent',
    },
  });
});

afterEach(() => removeTempDir(base));

// Several tests spawn a process and measure its timeout; a loaded Windows machine can take longer
// than the 5 s default to kill it and deliver the exit event (#128).
vi.setConfig({ testTimeout: 20_000 });

const run = async (
  request: Parameters<ExecSupervisor['run']>[0],
  signal?: AbortSignal,
): Promise<ExecEvent[]> => {
  const events: ExecEvent[] = [];
  await supervisor.run(request, (event) => events.push(event), signal);
  return events;
};

const textOf = (events: ExecEvent[]) =>
  events.flatMap((e) => (e.type === 'stdout' ? [e.text] : [])).join('');
const exitOf = (events: ExecEvent[]) => {
  const exit = events.find((e) => e.type === 'exit');
  expect(exit, 'an exit frame').toBeDefined();
  return exit as Extract<ExecEvent, { type: 'exit' }>;
};

describe('exec supervisor (F08, S46)', () => {
  it('wraps a command in setpriv so it cannot keep the daemon’s capabilities', () => {
    expect(setprivCommand(['python3', '-c', 'print(1)'], { uid: 1000, gid: 1000 })).toEqual([
      '/usr/bin/setpriv',
      '--reuid=1000',
      '--regid=1000',
      '--init-groups',
      '--inh-caps=-all',
      '--ambient-caps=-all',
      '--bounding-set=-all',
      '--no-new-privs',
      '--',
      'python3',
      '-c',
      'print(1)',
    ]);
    expect(setprivCommand(['id'], { uid: 1000, setprivPath: '/opt/setpriv' })[0]).toBe(
      '/opt/setpriv',
    );
    expect(setprivCommand(['id'], { uid: 1000 })).toContain('--regid=1000');
  });

  it('spawns the wrapped argv, not the bare command', async () => {
    const events: ExecEvent[] = [];
    const wrapped = new ExecSupervisor(
      {
        resolveExisting: async () => path.join(base, 'workspace'),
      } as unknown as SandboxPaths,
      {
        maxTimeoutMs: 10_000,
        maxOutputBytes: 1_000,
        env: { PATH: '/bin:/usr/bin', HOME: '/home/agent', LANG: 'C.UTF-8', USER: 'agent' },
        wrap: (argv) => [NODE, '-e', 'console.log(process.argv.slice(1).join(" "))', '--', ...argv],
      },
    );
    await wrapped.run({ argv: ['id', '-u'], cwd: '.', env: {}, timeoutMs: 10_000 }, (event) =>
      events.push(event),
    );

    expect(textOf(events).trim()).toBe('id -u');
  });

  it('runs a command in the workspace and streams its output, exit code and stderr', async () => {
    const events = await run({
      argv: argv("console.log('one'); console.error('two'); process.exit(3)"),
      cwd: '.',
      env: {},
      timeoutMs: 10_000,
    });

    expect(events[0]).toMatchObject({ type: 'start' });
    expect(textOf(events).trim()).toBe('one');
    expect(events.flatMap((e) => (e.type === 'stderr' ? [e.text] : [])).join('')).toContain('two');
    expect(exitOf(events)).toMatchObject({ code: 3, timedOut: false, truncated: false });
  });

  it('starts commands from a fixed environment and never inherits the daemon’s', async () => {
    process.env.SANDBOX_TOKEN = 'leak-me-please';
    process.env.SHITSUJI_TEST_SECRET = 'also-secret';
    try {
      const events = await run({
        argv: argv('console.log(JSON.stringify(process.env))'),
        cwd: '.',
        env: { EXTRA: 'yes' },
        timeoutMs: 10_000,
      });

      const env = JSON.parse(textOf(events)) as Record<string, string>;
      expect(env).not.toHaveProperty('SANDBOX_TOKEN');
      expect(env).not.toHaveProperty('SHITSUJI_TEST_SECRET');
      expect(env).toMatchObject({
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/home/agent',
        LANG: 'C.UTF-8',
        USER: 'agent',
        TERM: 'dumb',
        EXTRA: 'yes',
      });
    } finally {
      delete process.env.SANDBOX_TOKEN;
      delete process.env.SHITSUJI_TEST_SECRET;
    }
  });

  it('writes stdin and closes it', async () => {
    const events = await run({
      argv: argv("process.stdin.on('data', (d) => process.stdout.write(d))"),
      cwd: '.',
      env: {},
      timeoutMs: 10_000,
      stdin: 'typed yes\n',
    });

    expect(textOf(events)).toBe('typed yes\n');
    expect(exitOf(events).code).toBe(0);
  });

  it('kills a command that runs past its timeout', async () => {
    const started = Date.now();
    const events = await run({
      argv: argv('setTimeout(() => {}, 60000)'),
      cwd: '.',
      env: {},
      timeoutMs: 300,
    });

    expect(exitOf(events).timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('caps the output and says so', async () => {
    const events = await run({
      argv: argv("process.stdout.write('x'.repeat(5000))"),
      cwd: '.',
      env: {},
      timeoutMs: 10_000,
    });

    expect(textOf(events).length).toBeLessThanOrEqual(1_000);
    expect(exitOf(events).truncated).toBe(true);
  });

  it('reports a program that is not there and a cwd outside the workspace', async () => {
    const missing = await run({
      argv: ['no-such-program-xyz'],
      cwd: '.',
      env: {},
      timeoutMs: 10_000,
    });
    expect(missing).toContainEqual(expect.objectContaining({ type: 'error', code: 'not_found' }));

    const outside = await run({
      argv: argv("console.log('no')"),
      cwd: '../outside',
      env: {},
      timeoutMs: 10_000,
    });
    expect(outside).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'outside_root' }),
    );
  });

  it('stops a command by id, and reports an unknown one', async () => {
    const events: ExecEvent[] = [];
    const running = supervisor.run(
      {
        argv: argv('setTimeout(() => {}, 60000)'),
        cwd: '.',
        env: {},
        timeoutMs: 60_000,
      },
      (event) => {
        events.push(event);
        if (event.type === 'start') {
          expect(supervisor.signal(event.id, 'SIGTERM', 100)).toBe(true);
          expect(supervisor.signal('no-such-id')).toBe(false);
        }
      },
    );

    await running;
    expect(exitOf(events).signal).toBe('SIGTERM');
    expect(exitOf(events).timedOut).toBe(false);
  });

  it('stops a command when the caller aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const events: ExecEvent[] = [];
    const running = supervisor.run(
      {
        argv: argv('setTimeout(() => {}, 60000)'),
        cwd: '.',
        env: {},
        timeoutMs: 60_000,
      },
      (event) => events.push(event),
      controller.signal,
    );
    setTimeout(() => controller.abort(), 100);

    await running;
    expect(exitOf(events).signal).toBe('SIGTERM');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('gives a command the egress proxy variables, and NO_PROXY with nothing internal', async () => {
    const proxied = new ExecSupervisor(
      {
        resolveExisting: async () => path.join(base, 'workspace'),
      } as unknown as SandboxPaths,
      {
        maxTimeoutMs: 10_000,
        maxOutputBytes: 10_000,
        env: {
          PATH: '/bin:/usr/bin',
          HOME: '/home/agent',
          LANG: 'C.UTF-8',
          USER: 'agent',
          proxy: 'http://egress-proxy:3128',
        },
      },
    );
    const events: ExecEvent[] = [];
    await proxied.run(
      {
        argv: argv('console.log(JSON.stringify(process.env))'),
        cwd: '.',
        env: {},
        timeoutMs: 10_000,
      },
      (event) => events.push(event),
    );
    const env = JSON.parse(textOf(events).trim()) as Record<string, string>;

    expect(env).toMatchObject({
      HTTP_PROXY: 'http://egress-proxy:3128',
      HTTPS_PROXY: 'http://egress-proxy:3128',
      NO_PROXY: '127.0.0.1,localhost,::1',
    });
    // Windows environment names are case-insensitive, so only one spelling survives there.
    if (process.platform !== 'win32') {
      expect(env).toMatchObject({
        http_proxy: 'http://egress-proxy:3128',
        https_proxy: 'http://egress-proxy:3128',
        no_proxy: '127.0.0.1,localhost,::1',
      });
    }
    expect(env.NO_PROXY).not.toMatch(/core|postgres|egress-proxy/);
  });

  it.skipIf(process.platform === 'win32')(
    'stops the whole process group, including a detached child',
    async () => {
      const marker = path.join(base, 'workspace', 'leaked.txt');
      // The background child writes after a second; if the group is killed, it never does.
      const events: ExecEvent[] = [];
      const running = supervisor.run(
        {
          argv: ['sh', '-c', `(sleep 1; echo leaked > ${marker}) & wait`],
          cwd: '.',
          env: {},
          timeoutMs: 60_000,
        },
        (event) => {
          events.push(event);
          if (event.type === 'start') {
            setTimeout(() => supervisor.signal(event.id, 'SIGTERM', 100), 200);
          }
        },
      );

      await running;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(fs.existsSync(marker)).toBe(false);
      expect(exitOf(events).timedOut).toBe(false);
    },
  );
});
