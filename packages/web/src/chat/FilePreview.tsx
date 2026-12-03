import { useEffect, useState, type ReactNode } from 'react';
import {
  fileUrl,
  findFileReferences,
  loadFileText,
  previewKindOf,
  type FileReference,
} from '../api/files';

/**
 * The CSP added to every generated page before it goes into `srcdoc` (F07): no network, no
 * scripts, no frames; only inline styling and data images keep a document looking like itself.
 */
export const SANDBOX_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; frame-src 'none'; connect-src 'none'";

/** A generated page, ready for a sandboxed iframe. The original HTML is never parsed by the app. */
export function sandboxDocument(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`;
  return `${meta}\n${html}`;
}

/** One preview dialog: image and PDF inline, text and HTML fetched, everything else downloads. */
export function FilePreview({ file, onClose }: { file: FileReference; onClose: () => void }) {
  const kind = previewKindOf(file.name);
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (kind !== 'text' && kind !== 'html') return;
    let cancelled = false;
    setContent(null);
    setError(null);
    loadFileText(file.path)
      .then((text) => {
        if (!cancelled) setContent(text);
      })
      .catch(() => {
        if (!cancelled) setError('That file could not be opened.');
      });
    return () => {
      cancelled = true;
    };
  }, [file.path, kind]);

  let body: ReactNode;
  if (kind === 'image') {
    body = <img className="file-preview-image" src={fileUrl(file.path)} alt={file.name} />;
  } else if (kind === 'pdf') {
    body = (
      <iframe
        className="file-preview-pdf"
        title={`Preview of ${file.name}`}
        src={fileUrl(file.path)}
      />
    );
  } else if (kind === 'text') {
    body = error ? (
      <p className="error">{error}</p>
    ) : content === null ? (
      <p className="hint">Opening…</p>
    ) : (
      <pre className="file-preview-text" aria-label={`Preview of ${file.name}`}>
        {content}
      </pre>
    );
  } else if (kind === 'html') {
    body = error ? (
      <p className="error">{error}</p>
    ) : content === null ? (
      <p className="hint">Opening…</p>
    ) : (
      // F07: generated HTML only ever runs in a sandboxed srcdoc iframe. `sandbox=""` removes
      // same-origin and scripts; the CSP in the document removes the network too.
      <iframe
        className="file-preview-html"
        title={`Preview of ${file.name}`}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={sandboxDocument(content)}
      />
    );
  } else {
    body = <p className="hint">This file has no preview; download it to open it.</p>;
  }

  return (
    <div className="file-preview-backdrop" role="presentation" onClick={onClose}>
      <section
        className="file-preview"
        role="dialog"
        aria-modal="true"
        aria-label={`Preview of ${file.name}`}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="file-preview-header">
          <h2>{file.name}</h2>
          <button type="button" className="secondary" onClick={onClose}>
            Close
          </button>
        </header>
        <div className="file-preview-body">{body}</div>
        <a
          className="file-download"
          href={fileUrl(file.path, { download: true })}
          download={file.name}
        >
          Download {file.name}
        </a>
      </section>
    </div>
  );
}

/** Chips for the files an agent named in its reply, each opening a preview or a download (S66). */
export function FileReferences({ text }: { text: string }) {
  const references = findFileReferences(text);
  const [open, setOpen] = useState<FileReference | null>(null);
  if (references.length === 0) return null;

  return (
    <div className="file-references" aria-label="Files in this message">
      {references.map((file) => (
        <span className="file-reference" key={file.path}>
          <button
            type="button"
            className="link-button"
            onClick={() => setOpen(file)}
            aria-label={`Preview ${file.name}`}
          >
            {file.name}
          </button>
          <a
            className="file-reference-download"
            href={fileUrl(file.path, { download: true })}
            download={file.name}
            aria-label={`Download ${file.name}`}
          >
            Download
          </a>
        </span>
      ))}
      {open ? <FilePreview file={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}
