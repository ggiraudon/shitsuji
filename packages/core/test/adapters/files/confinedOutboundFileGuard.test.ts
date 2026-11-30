import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConfinedOutboundFileGuard,
  isSameFile,
} from '../../../src/adapters/files/ConfinedOutboundFileGuard.js';
import { OutboundFileRefused } from '../../../src/domain/errors.js';

let dataDir: string;
let workspace: string;
let handoff: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shitsuji-outbound-'));
  workspace = path.join(dataDir, 'workspace');
  handoff = path.join(dataDir, 'handoff');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(handoff, { recursive: true });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const guard = () => new ConfinedOutboundFileGuard([workspace, handoff]);

/** Writes a file, creating its folders, and returns its path. */
const write = (file: string, body = 'x'): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

describe('ConfinedOutboundFileGuard (#45)', () => {
  it('lets a file in the workspace or the handoff folder through', async () => {
    const inWorkspace = write(path.join(workspace, 'notes', 'report.md'));
    const inHandoff = write(path.join(handoff, 'outbox', 'photo.jpg'));

    const fromWorkspace = await guard().confine(inWorkspace);
    const fromHandoff = await guard().confine(inHandoff);
    expect(Buffer.from(fromWorkspace.bytes).toString()).toBe('x');
    expect(Buffer.from(fromHandoff.bytes).toString()).toBe('x');
  });

  it('returns the bytes it read, even when the folder is swapped for a link afterwards (#45)', async () => {
    const folder = path.join(handoff, 'outbox');
    const file = write(path.join(folder, 'report.txt'), 'the original report');
    const outside = path.join(dataDir, 'outside');
    write(path.join(outside, 'report.txt'), 'the owner key');

    const confined = await guard().confine(file);
    // A folder inside handoff becomes a link to an outside folder after the check: the path would
    // now resolve to the secret, but the guard already read the original bytes.
    fs.rmSync(folder, { recursive: true, force: true });
    fs.symlinkSync(outside, folder, 'junction');

    expect(Buffer.from(confined.bytes).toString()).toBe('the original report');
    expect(Buffer.from(confined.bytes).toString()).not.toContain('the owner key');
  });

  it('refuses a file next to them, such as the owner key or .env', async () => {
    const key = write(path.join(dataDir, 'owner.key'));

    await expect(guard().confine(key)).rejects.toThrow(OutboundFileRefused);
    await expect(guard().confine(key)).rejects.toThrow(
      /outside the workspace and the handoff folder/,
    );
  });

  it('refuses a folder that only starts with a root name, and a path that climbs out', async () => {
    const sibling = write(`${workspace}-backup/report.md`);
    const escape = write(path.join(workspace, '..', 'owner.key'));

    await expect(guard().confine(sibling)).rejects.toThrow(OutboundFileRefused);
    await expect(guard().confine(escape)).rejects.toThrow(OutboundFileRefused);
  });

  it('refuses a relative path', async () => {
    await expect(guard().confine('.env')).rejects.toThrow(/not absolute/);
  });

  it('refuses a link that points out of a root', async () => {
    const outside = path.join(dataDir, 'secrets');
    write(path.join(outside, 'key.txt'));
    // A junction needs no special rights on Windows; on Linux and macOS this is a plain symlink.
    fs.symlinkSync(outside, path.join(handoff, 'link'), 'junction');

    await expect(guard().confine(path.join(handoff, 'link', 'key.txt'))).rejects.toThrow(
      OutboundFileRefused,
    );
  });

  it('knows when the file at a path is no longer the one that was opened (#45)', async () => {
    const inside = write(path.join(handoff, 'report.txt'), 'report');
    const outside = write(path.join(dataDir, 'secrets', 'key.txt'), 'secret');
    const opened = fs.statSync(outside, { bigint: true });

    expect(await isSameFile(opened, outside)).toBe(true);
    // The check that catches a swap between the open and the path check: the handle is the outside
    // file, the checked path is inside, so they are not the same file.
    expect(await isSameFile(opened, inside)).toBe(false);
    expect(await isSameFile(opened, path.join(handoff, 'missing.txt'))).toBe(false);
  });
});
