import fs from 'node:fs';

/**
 * Remove a test's temporary directory. Windows can keep a handle on it for a moment after a killed
 * child process or a virus scan, so retry instead of failing the next test with EBUSY (#128).
 */
export function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
