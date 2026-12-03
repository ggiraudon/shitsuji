/** How the file API may present one file, chosen from its name (S66). */
export type FilePresentation =
  | { kind: 'image'; mediaType: string }
  | { kind: 'text'; mediaType: 'text/plain; charset=utf-8' }
  | { kind: 'pdf'; mediaType: 'application/pdf' }
  | { kind: 'other'; mediaType: string };

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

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
  '.svg',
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

const CONTENT_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  ...IMAGE_TYPES,
};

/**
 * Looks at a file name only. HTML is deliberately `text/plain`: the browser must never parse a
 * generated page as a same-origin document, because F07 allows it only inside a sandboxed
 * `srcdoc` iframe. The web UI fetches that text and builds the iframe itself.
 */
export function presentationOf(name: string): FilePresentation {
  const lower = name.toLowerCase();
  const ext = lower.slice(lower.lastIndexOf('.'));
  const image = IMAGE_TYPES[ext];
  if (image) return { kind: 'image', mediaType: image };
  if (ext === '.pdf') return { kind: 'pdf', mediaType: 'application/pdf' };
  if (TEXT_EXTENSIONS.has(ext)) return { kind: 'text', mediaType: 'text/plain; charset=utf-8' };
  return {
    kind: 'other',
    mediaType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
  };
}

/** A file name without its folders, as the download and preview name the owner sees. */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || 'file';
}

/** A safe attachment name: no folders, no leading dots, and bounded. */
export function safeFileName(name: string): string {
  const base = name
    .split(/[\\/]/)
    .pop()!
    .replace(/[^\w.\-() ]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return base || 'file';
}
