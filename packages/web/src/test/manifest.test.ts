import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface Manifest {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
}

const publicFile = (name: string): string => resolve(process.cwd(), 'public', name);
const manifest = JSON.parse(readFileSync(publicFile('manifest.webmanifest'), 'utf8')) as Manifest;
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('the installable web app (S68, U5)', () => {
  it('has an installable manifest with 192 and 512 icons', () => {
    expect(manifest.name).toBe('Shitsuji');
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);

    for (const size of ['192x192', '512x512']) {
      const icon = manifest.icons.find((candidate) => candidate.sizes === size);
      expect(icon, `an icon for ${size}`).toBeDefined();
      expect(icon!.type).toBe('image/png');
      expect(icon!.src.startsWith('/')).toBe(true);
    }
    expect(manifest.icons.some((icon) => icon.purpose?.includes('maskable'))).toBe(true);
  });

  it('ships the icon files the manifest names', () => {
    for (const icon of manifest.icons) {
      const bytes = readFileSync(resolve(process.cwd(), 'public', icon.src.replace(/^\//, '')));
      expect(bytes.subarray(0, 8), icon.src).toEqual(PNG_SIGNATURE);
    }
  });

  it('links the manifest and icons from the page', () => {
    expect(html).toContain('name="viewport" content="width=device-width, initial-scale=1.0"');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
    expect(html).toContain('name="theme-color"');
  });
});
