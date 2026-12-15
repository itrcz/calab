import { Fragment, memo, type ReactNode } from 'react';
import { CodeBlock } from './CodeBlock';
import { splitHits } from './highlight';
import { parseMarkdown, type MdNode } from './parse';
import { Spoiler } from './Spoiler';
import { leaveToBrowser } from '../newTab';
import { openContentLink as open } from '../../services/contentLink';
import { useLocale } from '../../i18n';
import { splitTaskKeys, type TaskKeyRenderer } from '../boards/taskKeys';

/** Search hits inside a message (in-room search): words to mark; `current` = the hit being viewed. */
export interface MdHighlight {
  words: string[];
  current: boolean;
}

function marked(text: string, hl: MdHighlight | undefined, k: string): ReactNode {
  if (!hl) return text;
  const parts = splitHits(text, hl.words);
  if (parts.length === 1) return text;
  return parts.map((p, i) =>
    i % 2 === 1 ? (
      <mark key={`${k}m${i}`} className={hl.current ? 'search-hit search-hit-current' : 'search-hit'}>
        {p}
      </mark>
    ) : (
      p
    ),
  );
}

/** A text run with its task keys drawn by `keys` (CBF-311): plain runs keep the search marks. */
function keyed(text: string, hl: MdHighlight | undefined, keys: TaskKeyRenderer, k: string): ReactNode {
  const runs = splitTaskKeys(text);
  if (runs.length === 1 && typeof runs[0] === 'string') return hl ? <Fragment key={k}>{marked(text, hl, k)}</Fragment> : text;
  return (
    <Fragment key={k}>
      {runs.map((r, j) => (typeof r === 'string' ? (hl ? <Fragment key={`${k}t${j}`}>{marked(r, hl, `${k}t${j}`)}</Fragment> : r) : keys(r.raw, r.key, `${k}k${j}`)))}
    </Fragment>
  );
}

/** `keys`: task keys in plain text become links (task texts, CBF-311); never inside a link or code. */
function render(nodes: MdNode[], mention: MentionRenderer, key = '', hl?: MdHighlight, keys?: TaskKeyRenderer): ReactNode[] {
  return nodes.map((n, i) => {
    const k = `${key}${i}`;
    switch (n.t) {
      case 'text':
        if (keys) return keyed(n.v, hl, keys, k);
        return hl ? <Fragment key={k}>{marked(n.v, hl, k)}</Fragment> : n.v;
      case 'br':
        return <br key={k} />;
      case 'code':
        return (
          <code key={k} className="rounded bg-code px-1 py-px font-mono text-[0.88em]">
            {n.v}
          </code>
        );
      case 'codeblock':
        return <CodeBlock key={k} code={n.v} lang={n.lang} />;
      case 'b':
        return <strong key={k}>{render(n.c, mention, `${k}.`, hl, keys)}</strong>;
      case 'i':
        return <em key={k}>{render(n.c, mention, `${k}.`, hl, keys)}</em>;
      case 's':
        return <s key={k}>{render(n.c, mention, `${k}.`, hl, keys)}</s>;
      case 'u':
        return <u key={k}>{render(n.c, mention, `${k}.`, hl, keys)}</u>;
      case 'spoiler':
        return <Spoiler key={k}>{render(n.c, mention, `${k}.`, hl, keys)}</Spoiler>;
      case 'quote':
        return (
          <blockquote key={k} className="md-quote">
            {render(n.c, mention, `${k}.`, hl, keys)}
          </blockquote>
        );
      case 'link':
        return (
          <a
            key={k}
            href={n.href}
            title={n.href}
            onClick={(e) => {
              if (leaveToBrowser(e)) return;
              e.preventDefault();
              open(n.href);
            }}
            className="text-accent-text hover:underline mobile:underline"
          >
            {render(n.c, mention, `${k}.`, hl)}
          </a>
        );
      case 'mention':
        return mention(n.v, k);
      default:
        return null;
    }
  });
}

/** Renders a mention node (`v`: user id, 'everyone' or 'here'); the caller knows the names. */
export type MentionRenderer = (v: string, key: string) => ReactNode;

export const Markdown = memo(function Markdown({ text, mention, highlight, taskKeys }: { text: string; mention: MentionRenderer; highlight?: MdHighlight | undefined; taskKeys?: TaskKeyRenderer | undefined }): ReactNode {
  // Memo row: re-render on a language switch too (ADR-0022).
  useLocale();
  return <>{render(parseMarkdown(text), mention, '', highlight, taskKeys)}</>;
});
