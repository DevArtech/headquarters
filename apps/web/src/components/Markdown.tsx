import { memo, type ReactElement } from "react";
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

/** A message as formatted text. No raw HTML: tags in a message show as the text they are. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} components={components}>{text}</ReactMarkdown>
    </div>
  );
});
