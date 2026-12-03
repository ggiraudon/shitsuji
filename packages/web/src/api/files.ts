/** How a file named in the workspace can be shown (S66). */
export type PreviewKind = 'image' | 'text' | 'pdf' | 'html' | 'other';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif']);

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.log',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.sh',
  '.sql',
  '.toml',
  '.ini',
  '.conf',
]);

const PREVIEW_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...TEXT_EXTENSIONS, '.pdf']);

/** Extensions that are a file even when there is no preview; the chip still offers a download. */
const DOWNLOAD_EXTENSIONS = new Set([
  ...PREVIEW_EXTENSIONS,
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.epub',
  '.mp3',
  '.wav',
  '.mp4',
]);

function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot === -1 ? '' : lower.slice(dot);
}

export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || 'file';
}

export function previewKindOf(name: string): PreviewKind {
  const ext = extensionOf(name);
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'other';
}

/** True when a chip and a preview make sense for this name; binaries still get a download. */
export function isPreviewable(name: string): boolean {
  return PREVIEW_EXTENSIONS.has(extensionOf(name)) || previewKindOf(name) === 'html';
}

/** True when a name looks like a workspace file, even one the browser cannot preview. */
export function isFileReference(name: string): boolean {
  return DOWNLOAD_EXTENSIONS.has(extensionOf(name));
}

/** The authenticated URL for a workspace or handoff file; `download` asks for an attachment. */
export function fileUrl(path: string, options: { download?: boolean } = {}): string {
  const query = new URLSearchParams({ path });
  if (options.download) query.set('download', '1');
  return `/api/files?${query.toString()}`;
}

/** Reads a text or generated HTML file for the preview; never stores it as a blob URL. */
export async function loadFileText(path: string): Promise<string> {
  const response = await fetch(fileUrl(path), { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`File refused with HTTP ${response.status}`);
  return await response.text();
}

/** A path a message names, before it is turned into a preview chip. */
export interface FileReference {
  path: string;
  name: string;
}

const LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g;
const CODE = /`([^`\n]+)`/g;

function looksLikeFile(path: string): boolean {
  if (!path || path.startsWith('#') || path.startsWith('/api/')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return false; // http:, data:, blob:, mailto:…
  const name = fileNameOf(path.split('?')[0] ?? path);
  return isFileReference(name);
}

/**
 * Files an agent names in its reply: Markdown links and inline code paths. Only relative paths and
 * the sandbox's `/handoff/...` or `/workspace/...` forms are considered, so an external link is never
 * turned into a file preview.
 */
export function findFileReferences(text: string): FileReference[] {
  const found = new Map<string, FileReference>();
  const add = (target: string): void => {
    const path = target.split('?')[0] ?? target;
    if (!looksLikeFile(path)) return;
    if (!found.has(path)) found.set(path, { path, name: fileNameOf(path) });
  };
  for (const match of text.matchAll(LINK)) add(match[2] ?? '');
  for (const match of text.matchAll(CODE)) add(match[1] ?? '');
  return [...found.values()];
}
