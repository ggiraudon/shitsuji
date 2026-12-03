import ReactMarkdown from 'react-markdown';
import { fileNameOf, fileUrl, isFileReference } from '../api/files';

/** A relative link to a file the agent made points at the authenticated file API (S66). */
function localFileHref(href: string | undefined): string | undefined {
  if (!href || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
  return isFileReference(fileNameOf(href)) ? fileUrl(href) : undefined;
}

/**
 * Renders a reply as Markdown (U1): raw HTML is never turned into elements, and links open in a new
 * tab with no opener access, so a reply cannot navigate the app. A link to a workspace file goes
 * through the file API instead of the current page (S66).
 */
export function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      components={{
        a: ({ href, children }) => (
          <a href={localFileHref(href) ?? href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
