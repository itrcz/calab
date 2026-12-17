/**
 * The read view of a task description (docs/08 «Доски»; board #107: edit and read look the same).
 * The markdown-lite text goes through the same converter the editor starts from (descriptionDoc)
 * and is drawn as the plain DOM the compact wiki editor produces — `.wiki-editor[data-compact]
 * .wiki-prose` with the shared rules of wiki/editor/prose.css — so paragraphs, lists, headings, tables,
 * links, emoji, pictures and document chips sit where they sit while editing. No editor is mounted
 * in read mode (task panels and lists stay light); only the doc → React mapping is here.
 */
import { Fragment, memo, useMemo, type ReactNode } from 'react';
import { FileText } from 'lucide-react';
import type { PmMark, PmNode } from '@calaba/wiki-doc/markdown';
import { CodeBlock } from '../../lib/markdown/CodeBlock';
import { t } from '../../i18n';
import { leaveToBrowser } from '../../lib/newTab';
import { openWikiLink } from '../../services/wiki';
import { wikiPageUrl } from '../../services/links';
import { openContentLink } from '../../services/contentLink';
import { memberName } from '../../stores/workspaces';
import { pageLinkLabel } from '../wiki/editor/types';
import '../wiki/editor/prose.css';
import '../wiki/editor/wiki.css';
import { descriptionToDoc } from './descriptionDoc';
import { splitTaskKeys, type TaskKeyRenderer } from '../../lib/boards/taskKeys';
import { useDocPageView } from './descriptionPages';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export type DescriptionImageRenderer = (id: string, alt: string) => ReactNode;

/**
 * A document chip (a wiki page linked in the text): the page's icon and live title — resolved by
 * the batch page-info ask with the wiki store as the fresher source — over the same DOM and CSS
 * as the editor's link. Degraded states carry no title and do not open; a live page opens the
 * wiki (the section on desktop, a pushed screen on the phone), ⌘/middle-click goes to the browser.
 */
const DescriptionPageChip = memo(function DescriptionPageChip({ workspaceId, pageId }: { workspaceId: string; pageId: string }): ReactNode {
  const v = useDocPageView(workspaceId, pageId);
  const live = v.state === 'page';
  return (
    <a
      className="wiki-page-link"
      data-state={v.state}
      data-page-id={pageId}
      data-testid="task-description-doc"
      // Inline in a sentence of the body text (like the links around it): the tap target rules of
      // the phone exempt it (e2e-visual mobile ALLOW), the description itself opens the editor.
      data-inline-target={live ? '' : undefined}
      {...(live ? { href: wikiPageUrl(pageId) ?? `/wiki/${pageId}`, title: v.title } : {})}
      onClick={(e) => {
        // The description around it is itself a button («edit»): the chip never starts it.
        e.stopPropagation();
        if (!live) {
          e.preventDefault();
          return;
        }
        if (leaveToBrowser(e)) return;
        e.preventDefault();
        openWikiLink(pageId);
      }}
    >
      <span className="wiki-page-link-icon" aria-hidden>
        {live && v.icon ? v.icon : <FileText className="size-4" strokeWidth={1.75} aria-hidden />}
      </span>
      <span className="wiki-page-link-title">{pageLinkLabel(v)}</span>
    </a>
  );
});

/** Plain text with its task keys drawn by `keys` (CBF-311): never in code or a link. */
function keyed(text: string, keys: TaskKeyRenderer | undefined, k: string): ReactNode {
  if (!keys) return text;
  const runs = splitTaskKeys(text);
  if (runs.length === 1 && typeof runs[0] === 'string') return text;
  return runs.map((r, j) => (typeof r === 'string' ? r : keys(r.raw, r.key, `${k}k${j}`)));
}

function marked(n: PmNode, k: string, keys: TaskKeyRenderer | undefined): ReactNode {
  const marks: readonly PmMark[] = n.marks ?? [];
  let out: ReactNode = marks.some((m) => m.type === 'code' || m.type === 'link') ? (n.text ?? '') : keyed(n.text ?? '', keys, k);
  // Same nesting as the editor: code innermost, link outermost.
  for (const type of ['code', 'strike', 'italic', 'bold', 'link']) {
    const m = marks.find((x) => x.type === type);
    if (!m) continue;
    if (type === 'code') out = <code>{out}</code>;
    else if (type === 'strike') out = <s>{out}</s>;
    else if (type === 'italic') out = <em>{out}</em>;
    else if (type === 'bold') out = <strong>{out}</strong>;
    else {
      const href = typeof m.attrs?.['href'] === 'string' ? m.attrs['href'] : '';
      out = (
        <a
          href={href}
          title={href}
          data-inline-target
          onClick={(e) => {
            e.stopPropagation();
            if (leaveToBrowser(e)) return;
            e.preventDefault();
            openContentLink(href);
          }}
        >
          {out}
        </a>
      );
    }
  }
  return <span key={k} style={{ display: 'contents' }}>{out}</span>;
}

function inline(nodes: readonly PmNode[] | undefined, ws: string, k: string, keys?: TaskKeyRenderer): ReactNode[] {
  return (nodes ?? []).map((n, i) => {
    const key = `${k}.${i}`;
    if (n.type === 'text') return n.marks?.length ? marked(n, key, keys) : keys ? <Fragment key={key}>{keyed(n.text ?? '', keys, key)}</Fragment> : (n.text ?? '');
    if (n.type === 'hardBreak') return <br key={key} />;
    if (n.type === 'mention') {
      const id = str(n.attrs?.['id']);
      return (
        <span key={key} className="wiki-mention" data-mention-user={id || undefined}>
          @{memberName(ws, id) || str(n.attrs?.['label'])}
        </span>
      );
    }
    const pageId = n.type === 'wikiPageLink' ? str(n.attrs?.['pageId']) : '';
    if (pageId) return <DescriptionPageChip key={key} workspaceId={ws} pageId={pageId} />;
    return inline(n.content, ws, key, keys);
  });
}

interface Ctx {
  ws: string;
  image: DescriptionImageRenderer;
  keys: TaskKeyRenderer | undefined;
}

function blocks(nodes: readonly PmNode[] | undefined, c: Ctx, k: string): ReactNode[] {
  return (nodes ?? []).map((n, i) => block(n, c, `${k}.${i}`));
}

function block(n: PmNode, c: Ctx, k: string): ReactNode {
  switch (n.type) {
    case 'paragraph':
      // An empty paragraph keeps its line like the editor's trailing break does (the blank lines the user typed).
      return <p key={k}>{n.content?.length ? inline(n.content, c.ws, k, c.keys) : <br />}</p>;
    case 'heading': {
      const H = `h${Math.min(3, Math.max(1, Number(n.attrs?.['level']) || 1))}` as 'h1' | 'h2' | 'h3';
      return <H key={k}>{inline(n.content, c.ws, k, c.keys)}</H>;
    }
    case 'bulletList':
      return <ul key={k}>{blocks(n.content, c, k)}</ul>;
    case 'orderedList': {
      const start = Number(n.attrs?.['start']) || 1;
      return (
        <ol key={k} {...(start !== 1 ? { start } : {})}>
          {blocks(n.content, c, k)}
        </ol>
      );
    }
    case 'listItem':
      return <li key={k}>{blocks(n.content, c, k)}</li>;
    case 'taskList':
      return (
        <ul key={k} data-type="taskList">
          {blocks(n.content, c, k)}
        </ul>
      );
    case 'taskItem': {
      const checked = n.attrs?.['checked'] === true;
      return (
        <li key={k} data-checked={checked}>
          <label>
            <input type="checkbox" checked={checked} disabled readOnly aria-label={t('boards.description')} />
          </label>
          <div>{blocks(n.content, c, k)}</div>
        </li>
      );
    }
    case 'blockquote':
      return <blockquote key={k}>{blocks(n.content, c, k)}</blockquote>;
    case 'horizontalRule':
      return <hr key={k} />;
    case 'codeBlock':
      return <CodeBlock key={k} code={(n.content ?? []).map((x) => x.text ?? '').join('')} lang={typeof n.attrs?.['language'] === 'string' ? n.attrs['language'] : ''} />;
    case 'image':
      return (
        <div key={k} className="wiki-image">
          {c.image(str(n.attrs?.['fileId']), str(n.attrs?.['alt']))}
        </div>
      );
    case 'table':
      // Same DOM as the editor's table (extensions.ts): a scrolling wrapper, cells hold paragraphs.
      return (
        // tabIndex: a wide table scrolls sideways, and a scroll area must be reachable from the keyboard.
        <div key={k} className="tableWrapper" tabIndex={0}>
          <table className="wiki-table">
            <tbody>
              {(n.content ?? []).map((row, ri) => (
                <tr key={`${k}.${ri}`}>
                  {(row.content ?? []).map((cell, ci) => {
                    const Cell = cell.type === 'tableHeader' ? 'th' : 'td';
                    return <Cell key={`${k}.${ri}.${ci}`}>{blocks(cell.content, c, `${k}.${ri}.${ci}`)}</Cell>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    default:
      // Callouts and the like (a pasted markdown): their text, nothing is dropped.
      return n.content ? <div key={k}>{blocks(n.content, c, k)}</div> : null;
  }
}

/** `taskKeys`: task keys in the text are links (a task's own description, CBF-311); a stable function. */
export const DescriptionView = memo(function DescriptionView({ workspaceId, description, image, taskKeys }: { workspaceId: string; description: string; image: DescriptionImageRenderer; taskKeys?: TaskKeyRenderer | undefined }): ReactNode {
  const doc = useMemo(() => descriptionToDoc(description, (id) => memberName(workspaceId, id)), [description, workspaceId]);
  return (
    <div className="wiki-editor" data-compact>
      <div className="wiki-prose" style={{ whiteSpace: 'pre-wrap' }}>
        {blocks(doc.content, { ws: workspaceId, image, keys: taskKeys }, 'b')}
      </div>
    </div>
  );
});
