import ReactMarkdown from 'react-markdown';
import { fileNameOf, fileUrl, isFileReference } from '../api/files';

/** A relative link to a file the agent made points at the authenticated file API (S66). */
function localFileHref(href: string | undefined): string | undefined {
  if (!href || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
  return isFileReference(fileNameOf(href)) ? fileUrl(href) : undefined;
}

/**
 * The URL an image may load from: same origin, `data:` or `blob:`. Anything else is a remote host
 * that would see the request (and whatever its path encodes), so it is never loaded (S64).
 */
function safeImageSource(src: string | undefined): string | undefined {
  if (!src) return undefined;
  try {
    const url = new URL(src, window.location.href);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return src;
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin === window.location.origin
    ) {
      return src;
    }
  } catch {
    // Not a URL we can classify; do not load it.
  }
  return undefined;
}

/** The targets a reply's links may use: http(s), mailto, or a relative path on this site. */
function safeLinkTarget(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, window.location.href);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      return href;
    }
  } catch {
    // Not a URL we can classify.
  }
  return undefined;
}

/**
 * Renders a reply as Markdown (U1): raw HTML is never turned into elements, links open in a new tab
 * with no opener access, images load only from this site or `data:`/`blob:` URLs, and a remote image
 * becomes a plain link instead. A link to a workspace file goes through the file API (S66).
 */
export function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      // The components below decide what may load and what may be followed; the default transform
      // would strip the data: and blob: images the app allows.
      urlTransform={(url) => url}
      components={{
        a: ({ href, children }) => {
          const target = localFileHref(href) ?? safeLinkTarget(href);
          return target ? (
            <a href={target} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ) : (
            <span>{children}</span>
          );
        },
        img: ({ src, alt }) => {
          const raw = typeof src === 'string' ? src : undefined;
          const safe = safeImageSource(raw);
          const label = alt?.trim() || 'image';
          if (safe) return <img src={safe} alt={alt ?? ''} loading="lazy" />;
          const href = safeLinkTarget(raw);
          if (!href) return <span>{label}</span>;
          return (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {label}
            </a>
          );
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
