import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { OutboundFileRefused } from '../../domain/errors.js';
import type { ConfinedOutboundFile, OutboundFileGuard } from '../../ports/OutboundFileGuard.js';

/**
 * Lets a reply attach only files inside the roots it was built with: the workspace and the handoff
 * folder (F06, #45). The file is opened and its handle checked (`fstat`: a regular file) before its
 * real path is compared with every root, so a symlink pointing out of a root is refused as well, and
 * the bytes are read from that same open handle. The channel never sees the path again, so a folder
 * or file swapped for a symlink after this call cannot redirect the read. The handle must also be the
 * very file found at the checked real path (same device and inode), so a swap between the open and the
 * path check cannot make an outside file pass for an inside one.
 */
export class ConfinedOutboundFileGuard implements OutboundFileGuard {
  constructor(
    /** The folders a file may come from, absolute: the workspace and `<dataDir>/handoff`. */
    private readonly roots: readonly string[],
  ) {}

  /**
   * Opens the file, refuses anything that is not a regular file inside a root, and returns the bytes
   * read from the open handle; throws `OutboundFileRefused` otherwise.
   */
  async confine(file: string): Promise<ConfinedOutboundFile> {
    if (!path.isAbsolute(file)) {
      throw new OutboundFileRefused(file, 'the path is not absolute');
    }
    let handle: FileHandle;
    try {
      handle = await fs.open(file, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      throw new OutboundFileRefused(file, `it could not be opened (${code})`);
    }
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        throw new OutboundFileRefused(file, 'it is not a regular file');
      }
      const real = await realPath(file);
      for (const root of this.roots) {
        if (isInside(real, await realPath(root))) {
          if (!(await isSameFile(stats, real))) {
            throw new OutboundFileRefused(file, 'it changed while it was being checked');
          }
          return { bytes: await handle.readFile() };
        }
      }
      throw new OutboundFileRefused(file, 'it is outside the workspace and the handoff folder');
    } finally {
      await handle.close();
    }
  }
}

/** The identity fields of a file, as `stat({ bigint: true })` reports them. */
export interface FileIdentity {
  /** The device the file is on. */
  dev: bigint;
  /** The file's inode (its file index on Windows). */
  ino: bigint;
}

/** True when the file now at `real` is the one `opened` describes; a missing file is not the same. */
export async function isSameFile(opened: FileIdentity, real: string): Promise<boolean> {
  try {
    const current = await fs.stat(real, { bigint: true });
    return current.dev === opened.dev && current.ino === opened.ino;
  } catch {
    return false;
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
