// Safe Markdown: no raw HTML (react-markdown default), http(s)/mailto links only, images shown as links.
import { memo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/core';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import yaml from 'highlight.js/lib/languages/yaml';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import rust from 'highlight.js/lib/languages/rust';
import java from 'highlight.js/lib/languages/java';
import diff from 'highlight.js/lib/languages/diff';
import markdown from 'highlight.js/lib/languages/markdown';
import { Button } from '../ui/index.ts';

for (const [name, lang] of Object.entries({ typescript, javascript, json, bash, python, sql, yaml, xml, css, go, rust, java, diff, markdown })) {
  hljs.registerLanguage(name, lang);
}
const ALIASES: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', sh: 'bash', shell: 'bash',
  zsh: 'bash', py: 'python', yml: 'yaml', html: 'xml', md: 'markdown', rs: 'rust' };

const SAFE_URL = /^(https?:|mailto:)/i;

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const name = ALIASES[lang] ?? lang;
  let html: string | null = null;
  try {
    // highlight.js escapes the source; output contains only its own <span> markup.
    if (name && hljs.getLanguage(name)) html = hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
  } catch { html = null; }
  return (
    <div className="codeblock">
      <div className="codeblock-bar">
        <span>{lang || 'text'}</span>
        <Button size="sm" onClick={() => {
          void navigator.clipboard.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); });
        }}>{copied ? 'Copied' : 'Copy'}</Button>
      </div>
      <pre>{html != null ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}</pre>
    </div>
  );
}

const components: Components = {
  a: ({ href, children }) => href && SAFE_URL.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span className="dead-link">{children}</span>,
  img: ({ src, alt }) => typeof src === 'string' && SAFE_URL.test(src)
    ? <a href={src} target="_blank" rel="noopener noreferrer">[image: {alt || src}]</a>
    : <span>[image: {alt}]</span>,
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const text = String(children ?? '');
    const m = /language-([\w+-]+)/.exec(className ?? '');
    if (m || text.includes('\n')) return <CodeBlock lang={m?.[1] ?? ''} code={text.replace(/\n$/, '')} />;
    return <code>{children}</code>;
  },
  table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
};

/** Inline elements only: a one-line title keeps emphasis, code and links; block structure is unwrapped to its text. */
const INLINE_ELEMENTS = ['strong', 'em', 'del', 'code', 'a'];
const inlineComponents: Components = { ...components, code: ({ children }) => <code>{children}</code> };

/**
 * One line of Markdown written by an agent (a question used as a title): rendered with the same parser as messages,
 * keeping inline formatting only, so `*Item response model v1*` shows as emphasis, never as asterisks.
 */
export const InlineMarkdown = memo(function InlineMarkdown({ text }: { text: string }): ReactNode {
  return (
    <span className="md-inline">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={inlineComponents} allowedElements={INLINE_ELEMENTS} unwrapDisallowed skipHtml>{text}</ReactMarkdown>
    </span>
  );
});

export const Markdown = memo(function Markdown({ text }: { text: string }): ReactNode {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>{text}</ReactMarkdown>
    </div>
  );
});
