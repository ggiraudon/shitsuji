import fs from 'node:fs/promises';
import path from 'node:path';
import { OutboundFileRefused } from '../../domain/errors.js';
import type { OutboundFileGuard } from '../../ports/OutboundFileGuard.js';

/**
 * Lets a reply attach only files inside the roots it was built with: the workspace and the handoff
 * folder (F06, #45). The file and every root are resolved with `realpath` before they are compared, so
 * a symlink pointing out of a root is refused as well, and the resolved path is what the channel
 * adapter reads. A relative path is refused outright: a tool result must name an absolute one.
 */
export class ConfinedOutboundFileGuard implements OutboundFileGuard {
  constructor(
    /** The folders a file may come from, absolute: the workspace and `<dataDir>/handoff`. */
    private readonly roots: readonly string[],
  ) {}

  /** Returns the real path when it is inside a root, and throws `OutboundFileRefused` otherwise. */
  async confine(file: string): Promise<string> {
    if (!path.isAbsolute(file)) {
      throw new OutboundFileRefused(file, 'the path is not absolute');
    }
    const real = await realPath(file);
    for (const root of this.roots) {
      if (isInside(real, await realPath(root))) return real;
    }
    throw new OutboundFileRefused(file, 'it is outside the workspace and the handoff folder');
  }
}

/**
 * The real path of `target`, following symlinks. A part that does not exist yet keeps its name after
 * its deepest existing ancestor is resolved, so a missing file under a symlinked folder still compares
 * as inside that folder.
 */
async function realPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target
      ? path.resolve(target)
      : path.join(await realPath(parent), path.basename(target));
  }
}

/**
 * True when `file` is `root` or below it. `path.relative` keeps `..` out of it and compares
 * case-insensitively on Windows, so a root spelled differently is still recognised.
 */
function isInside(file: string, root: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
