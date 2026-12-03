import { memo, useMemo, type ReactElement } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./Surfaces";

const stop = (e: { stopPropagation(): void }) => e.stopPropagation(); // a link inside a clickable caption or note only follows the link

const components: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer" onClick={stop}>{children}</a>,
  // never load a remote image just because a message names one: anything a message quotes could name a tracker
  img: ({ src, alt }) => <a href={src} target="_blank" rel="noopener noreferrer" onClick={stop}>{alt || src}</a>,
  pre: ({ children }) => {
    const code = children as ReactElement<{ className?: string; children?: unknown }>;
    const language = /language-(\S+)/.exec(code.props?.className ?? "")?.[1];
    return <CodeBlock code={String(code.props?.children ?? "").replace(/\n$/, "")} language={language} />;
  },
  table: ({ children }) => <div className="md-table"><table>{children}</table></div>,
};

const plugins = [remarkGfm, remarkBreaks];

/**
 * Markdown renumbers an ordered list from its first number, so a countdown written "10. 9. 8." shows as 10, 11, 12. Each item
 * keeps the number it was written with instead, read from the message's own text at the item's position.
 */
function withSourceNumbers(text: string): Components {
  return {
    ...components,
    li: ({ node, children, ...props }) => {
      const start = node?.position?.start.offset;
      const m = start === undefined ? null : /^\s*(\d{1,9})[.)]/.exec(text.slice(start, start + 12));
      return <li {...props} {...(m ? { value: Number(m[1]) } : {})}>{children}</li>;
    },
  };
}

/**
 * A message as formatted text. No raw HTML: tags in a message show as the text they are. inline: for a line inside
 * something else (a list item, a step), with no paragraph of its own.
 */
export const Markdown = memo(function Markdown({ text, inline }: { text: string; inline?: boolean }) {
  const parts = useMemo(() => withSourceNumbers(text), [text]);
  if (inline)
    return (
      <span className="md md-inline">
        <ReactMarkdown remarkPlugins={plugins} components={parts} disallowedElements={["p"]} unwrapDisallowed>{text}</ReactMarkdown>
      </span>
    );
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} components={parts}>{text}</ReactMarkdown>
    </div>
  );
});
