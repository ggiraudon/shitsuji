import ReactMarkdown from 'react-markdown';

/**
 * Renders a reply as Markdown (U1): raw HTML is never turned into elements, and links open in a new
 * tab with no opener access, so a reply cannot navigate the app.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      components={{
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
