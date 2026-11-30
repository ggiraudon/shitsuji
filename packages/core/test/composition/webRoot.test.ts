import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shitsujiConfigSchema } from '../../src/composition/config/schema.js';
import { webRootOf } from '../../src/composition/createShitsuji.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** A temp folder with a built index.html at `relative`. */
async function fixture(relative: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'shitsuji-web-root-'));
  dirs.push(base);
  const root = path.join(base, ...relative.split('/'));
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'index.html'), '<!doctype html>');
  return base;
}

describe('webRootOf (S63)', () => {
  it('lets api.webRoot win, without checking that it exists', () => {
    const config = shitsujiConfigSchema.parse({ api: { webRoot: '/somewhere/else' } });
    expect(webRootOf(config, '/nowhere')).toBe('/somewhere/else');
  });

  it('finds the source build from the repository root or from packages/core', async () => {
    const base = await fixture('packages/web/dist');
    const config = shitsujiConfigSchema.parse({});
    const expected = path.join(base, 'packages', 'web', 'dist');
    expect(webRootOf(config, base)).toBe(expected);
    expect(webRootOf(config, path.join(base, 'packages', 'core'))).toBe(expected);
  });
});
