import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { TaskGitLink, TaskRelease } from '@calaba/protocol';
import { ArrowUpRight, ChevronRight, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Link2, Rocket, Unlink } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import * as ContextMenu from '../../components/radix/context-menu';
import { Tip, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { gitLinkView, isWebUrl, prIds, prRefParts, prWhen, splitGitLinks, type GitGlyph } from '../../lib/boards/git';
import { pipelineUrl, releaseLabel } from '../../lib/boards/releases';
import { fmt } from '../../lib/format';
import { isSafeHref } from '../../lib/markdown/parse';
import { platform } from '../../platform';
import { unlinkGitLink } from '../../services/automations';
import { copyText } from '../../services/boards';
import { gitLinksOf, useAutomations } from '../../stores/automations';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';

/**
 * Git links of a task (ADR-0060 §4, docs/08 «Доски»): the panel's «Git» section under the
 * attachments — one row per branch / commit that mentions the task key, newest first (pull
 * requests have their own «PR / MR» block, PrSection); a click opens it in the browser (the same
 * safe path as links in messages: http(s) only, through the main process). The kanban card shows
 * the counter `⎇ N` as its own leaf.
 */
export function GitSection({ taskId, canEdit = false }: { taskId: string; canEdit?: boolean }): ReactNode {
  const flat = useAutomations(useShallow((s) => gitLinksOf(s, taskId).flatMap((l) => [l.kind, l.id] as const)));
  const g = splitGitLinks(flat);
  const n = g.branches.length + g.commits.length;
  if (n === 0) return null;
  return (
    <section className="flex flex-col gap-0.5" aria-label={t('git.section')} data-testid="task-git">
      <h3 className="flex items-center gap-1.5 pb-1 text-caption font-semibold text-muted">
        <GitBranch className="size-3.5" aria-hidden /> {t('git.section')}
        <span className="font-normal tabular-nums">{n}</span>
      </h3>
      {g.branches.map((id) => (
        <GitLinkLine key={id} taskId={taskId} id={id} canEdit={canEdit} />
      ))}
      {g.commits.length > 0 ? <CommitsGroup taskId={taskId} ids={g.commits} canEdit={canEdit} /> : null}
    </section>
  );
}

const GitLinkLine = memo(function GitLinkLine({ taskId, id, canEdit }: { taskId: string; id: string; canEdit: boolean }): ReactNode {
  const link = useAutomations((s) => gitLinksOf(s, taskId).find((l) => l.id === id));
  return link ? <GitLinkRow link={link} canEdit={canEdit} /> : null;
});

/**
 * The section's commits: pull requests and branches are the section's face; the commit
 * flow folds into one «Коммиты · N» row — a click unfolds the commit lines under it (remembered,
 * like the section collapse flags). A click on a line still opens it in the browser.
 */
function CommitsGroup({ taskId, ids, canEdit }: { taskId: string; ids: readonly string[]; canEdit: boolean }): ReactNode {
  const open = useBoardsUi((s) => s.gitCommitsOpen);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => useBoardsUi.getState().toggleGitCommits()}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-control hover:bg-hover"
        data-testid="git-commits-toggle"
      >
        <ChevronRight className={cx('size-3.5 shrink-0 text-faint transition-transform duration-[var(--motion-fast)]', open && 'rotate-90')} aria-hidden />
        <GitCommitHorizontal className="size-4 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t('git.commits')}</span>
        <span className="shrink-0 text-caption tabular-nums text-faint">{ids.length}</span>
      </button>
      {open
        ? ids.map((id) => (
            <div key={id} className="pl-5">
              <GitLinkLine taskId={taskId} id={id} canEdit={canEdit} />
            </div>
          ))
        : null}
    </>
  );
}

const GLYPH: Record<GitGlyph, { Icon: typeof GitBranch; className: string }> = {
  branch: { Icon: GitBranch, className: 'text-muted' },
  'pr-open': { Icon: GitPullRequest, className: 'text-[var(--color-green-text)]' },
  'pr-draft': { Icon: GitPullRequestDraft, className: 'text-muted' },
  'pr-merged': { Icon: GitMerge, className: 'text-[#bf5af2]' },
  'pr-closed': { Icon: GitPullRequestClosed, className: 'text-faint' },
  commit: { Icon: GitCommitHorizontal, className: 'text-muted' },
};

export function openGitLink(url: string): void {
  if (isWebUrl(url) && isSafeHref(url)) void platform.app.openExternal(url);
}

/**
 * The right-click menu of a git row (CBF-306): «Открыть» (what a click does) and «Копировать
 * ссылку» — the address is long and awkward to read out of the row; on the phone the menu is the
 * long press. `children` is the row itself (a span around it keeps the row's own Tip intact);
 * `block` stretches the span to its line — the full-row plates of «PR / MR» and «Git», while a
 * release value keeps its own inline width inside the properties row. `onUnlink` (whoever may
 * edit the task, CBF-315) adds «Отвязать от задачи» for a link that does not belong here.
 */
function GitRowMenu({
  url,
  children,
  testId,
  block = true,
  onUnlink,
}: {
  url: string;
  children: ReactNode;
  testId: string;
  block?: boolean;
  onUnlink?: () => void;
}): ReactNode {
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>
        <span className={cx('inline-flex min-w-0 max-w-full', block && 'w-full')}>{children}</span>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'min-w-52')} data-testid={testId}>
          <ContextMenu.Item className={menuItem} onSelect={() => openGitLink(url)} data-testid={`${testId}-open`}>
            <ArrowUpRight className="size-4" aria-hidden /> {t('git.openExternal')}
          </ContextMenu.Item>
          <ContextMenu.Item className={menuItem} onSelect={() => copyText(url, t('boards.linkCopied'))} data-testid={`${testId}-copy`}>
            <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
          </ContextMenu.Item>
          {onUnlink ? (
            <>
              <ContextMenu.Separator className={menuSeparator} />
              <ContextMenu.Item className={cx(menuItem, 'text-danger-text')} onSelect={onUnlink} data-testid={`${testId}-unlink`}>
                <Unlink className="size-4" aria-hidden /> {t('git.unlink')}
              </ContextMenu.Item>
            </>
          ) : null}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/**
 * The task panel's «Релиз» (board task #101): one per environment, newest first — «prod ·
 * 4929cf3»; with a pipeline address the value opens it in the browser (the same safe path).
 */
export function ReleaseValues({ releases, className }: { releases: readonly TaskRelease[]; className: string }): ReactNode {
  return releases.map((r) => {
    const url = pipelineUrl(r.url);
    const body = (
      <>
        <Rocket className="size-3.5 shrink-0 text-muted" aria-hidden /> <span className="truncate">{releaseLabel(r)}</span>
      </>
    );
    return url ? (
      <GitRowMenu key={r.releaseId} url={url} testId="release-context" block={false}>
        <button type="button" onClick={() => openGitLink(url)} title={t('git.openLink', { url })} className={className} data-testid="prop-release">
          {body}
        </button>
      </GitRowMenu>
    ) : (
      <span key={r.releaseId} className={className} data-testid="prop-release">
        {body}
      </span>
    );
  });
}

/**
 * One link: kind glyph, «repo#123» / branch / short SHA, title, «упоминание» when the task is only
 * named in passing (CBF-315), author, relative time.
 */
export function GitLinkRow({ link, now, canEdit = false }: { link: TaskGitLink; now?: Date; canEdit?: boolean }): ReactNode {
  const v = gitLinkView(link);
  const g = GLYPH[v.glyph];
  const at = link.updatedAt ?? link.createdAt;
  const when = at ? timestampDate(at) : null;
  const kind = v.state ? `${t(v.kind)} · ${t(v.state)}` : t(v.kind);
  return (
    <GitRowMenu url={link.url} testId="git-link-context" onUnlink={canEdit ? () => void unlinkGitLink(link.taskId, link.id) : undefined}>
      <button
        type="button"
        onClick={() => openGitLink(link.url)}
        title={t('git.openLink', { url: link.url })}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-control hover:bg-hover"
        data-testid="git-link"
        data-glyph={v.glyph}
      >
        <g.Icon className={`size-4 shrink-0 ${g.className}`} aria-label={kind} />
        <span className="shrink-0 truncate font-mono text-caption text-muted" style={{ maxWidth: '45%' }}>
          {v.ref}
        </span>
        <span className="min-w-0 flex-1 truncate">{v.title}</span>
        {link.mention ? <MentionTag /> : null}
        {/* The phone has no room for both: the mark says more than the author there (CBF-315). */}
        {link.author ? <span className={cx('max-w-24 shrink-0 truncate text-caption text-muted', link.mention && 'mobile:hidden')}>{link.author}</span> : null}
        {when ? (
          <span className="shrink-0 text-caption tabular-nums text-faint" title={fmt.full(when)}>
            {fmt.relative(when, now)}
          </span>
        ) : null}
      </button>
    </GitRowMenu>
  );
}

/** «упоминание» (CBF-315): the link names the task in passing — no rules, no releases. */
function MentionTag(): ReactNode {
  return (
    <span className="shrink-0 text-caption text-faint" title={t('git.mentionHint')} data-testid="git-mention">
      {t('git.mention')}
    </span>
  );
}

/**
 * The card's «⎇ N» (ADR-0060 §4): a leaf on the task's counter — a TASK_GIT_LINKS_UPDATE
 * re-renders this chip, not the card.
 */
export const GitBadge = memo(function GitBadge({ id }: { id: string }): ReactNode {
  const live = useAutomations((s) => s.gitCounts[id]);
  const stored = useBoards((s) => s.tasks[id]?.gitLinksCount ?? 0);
  const n = live ?? stored;
  if (!n) return null;
  return (
    <span className="inline-flex h-5 items-center gap-1 px-1 text-micro tabular-nums text-muted" title={t('git.chip', { n })} data-testid="card-git">
      <GitBranch className="size-3" aria-hidden />
      {n}
    </span>
  );
});

/**
 * «PR / MR» (docs/08 «Доски»): the task's pull / merge requests as the first block of the
 * properties column — open, drafts, merged, closed (prIds). Nothing without them. More than
 * PR_VISIBLE rows fold to the first three (CBF-305) so the properties below stay in sight; each
 * row is a leaf with its own selector; its hover card mounts only on hover (the lazy Tip).
 */
export const PrSection = memo(function PrSection({ taskId, canEdit = false }: { taskId: string; canEdit?: boolean }): ReactNode {
  const ids = useAutomations(useShallow((s) => prIds(gitLinksOf(s, taskId))));
  if (ids.length === 0) return null;
  // The fold is the view's own state, and a new task starts folded again: the key remounts
  // the block when the task changes; closing the task unmounts it.
  return <PrBlock key={taskId} taskId={taskId} ids={ids} canEdit={canEdit} />;
});

/** The folded «PR / MR» shows this many rows; «Ещё N» unfolds them (CBF-305). */
const PR_VISIBLE = 3;

/**
 * The block of «PR / MR»: the title row carries its own fold — «PR / MR · 5 …… Ещё 2» (CBF-306:
 * the toggle left its full-width row under the list, so the fold costs no vertical of its own);
 * unfolding in place (rows appear below; the column's scroll stays). prIds already put the open
 * ones and drafts first, so a folded block hides the merged and closed ones.
 */
function PrBlock({ taskId, ids, canEdit }: { taskId: string; ids: readonly string[]; canEdit: boolean }): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const hidden = ids.length - PR_VISIBLE;
  const shown = expanded || hidden <= 0 ? ids : ids.slice(0, PR_VISIBLE);
  return (
    <section className="flex flex-col gap-0.5" aria-label={t('git.prSection')} data-testid="task-prs">
      <div className="flex min-h-6 items-center gap-1 px-2 pb-0.5 mobile:px-0 mobile:pb-1">
        <h3 className="flex items-center gap-1.5 text-caption font-semibold text-muted">
          <GitPullRequest className="size-3.5" aria-hidden /> {t('git.prSection')}
          <span className="font-normal tabular-nums">{ids.length}</span>
        </h3>
        {hidden > 0 ? (
          <>
            <span className="min-w-2 flex-1" />
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="flex h-6 shrink-0 items-center gap-0.5 rounded-[var(--radius-control)] px-1.5 text-caption font-normal text-muted hover:bg-hover hover:text-fg mobile:tap-h"
              data-testid="pr-toggle"
            >
              <ChevronRight className={cx('size-3.5 shrink-0 text-faint transition-transform duration-[var(--motion-fast)]', expanded && 'rotate-90')} aria-hidden />
              <span className="min-w-0 whitespace-nowrap">{expanded ? t('git.prCollapse') : t('git.prMore', { n: hidden })}</span>
            </button>
          </>
        ) : null}
      </div>
      {shown.map((id) => (
        <PrLine key={id} taskId={taskId} id={id} canEdit={canEdit} />
      ))}
    </section>
  );
}

const PrLine = memo(function PrLine({ taskId, id, canEdit }: { taskId: string; id: string; canEdit: boolean }): ReactNode {
  const link = useAutomations((s) => gitLinksOf(s, taskId).find((l) => l.id === id));
  return link ? <PrRow link={link} canEdit={canEdit} /> : null;
});

/**
 * One pull request: state glyph, «repo#N» and the title, truncated, «упоминание» when the task is
 * only named in its description (CBF-315); a click opens it outside.
 */
export function PrRow({ link, canEdit = false }: { link: TaskGitLink; canEdit?: boolean }): ReactNode {
  const v = gitLinkView(link);
  const parts = prRefParts(link);
  const g = GLYPH[v.glyph];
  return (
    <GitRowMenu url={link.url} testId="pr-link-context" onUnlink={canEdit ? () => void unlinkGitLink(link.taskId, link.id) : undefined}>
      <Tip label={<PrCard link={link} />} side="left" block>
        <button
          type="button"
          onClick={() => openGitLink(link.url)}
          aria-label={`${v.ref} ${v.title} · ${t(v.state ?? v.kind)}${link.mention ? ` · ${t('git.mention')}` : ''}`}
          className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-control hover:bg-hover mobile:tap-h"
          data-testid="pr-link"
          data-glyph={v.glyph}
        >
          <g.Icon className={`size-4 shrink-0 ${g.className}`} aria-hidden />
          <span className="flex min-w-0 max-w-[45%] shrink-0 font-mono text-caption text-muted">
            <span className="min-w-0 truncate">{parts.repo}</span>
            <span className="shrink-0">{parts.num}</span>
          </span>
          <span className="min-w-0 flex-1 truncate">{v.title}</span>
          {link.mention ? <MentionTag /> : null}
        </button>
      </Tip>
    </GitRowMenu>
  );
}

/**
 * The hover card of a pull request: the title (two lines), the reference, the state, the
 * author, when it was opened / merged / closed, and — when the host's webhook stated it (GitHub,
 * Gitea) — the files changed and lines added / removed. Mounted only while shown.
 */
export function PrCard({ link, now }: { link: TaskGitLink; now?: Date }): ReactNode {
  const v = gitLinkView(link);
  const g = GLYPH[v.glyph];
  const when = prWhen(link);
  const d = link.diff;
  return (
    <div className="flex w-64 max-w-full flex-col gap-1 px-1 py-0.5 text-caption" data-testid="pr-card">
      <span className="line-clamp-2 break-words text-control font-medium text-fg">{v.title || v.ref}</span>
      <span className="truncate font-mono text-muted">{v.ref}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-muted">
        <g.Icon className={`size-3.5 shrink-0 ${g.className}`} aria-hidden />
        <span className="shrink-0">{v.state ? t(v.state) : t(v.kind)}</span>
        {link.author ? (
          <>
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate">{link.author}</span>
          </>
        ) : null}
      </span>
      {when ? <span className="text-muted">{t(when.key, { when: fmt.relative(timestampDate(when.at), now) })}</span> : null}
      {link.mention ? <span className="text-muted">{t('git.mentionHint')}</span> : null}
      {d ? (
        <span className="flex items-center gap-2 tabular-nums text-muted" title={t('git.lines', { add: d.additions, del: d.deletions })} data-testid="pr-diff">
          <span>{plural('git.files', d.files)}</span>
          <span className="text-[var(--color-green-text)]">+{d.additions}</span>
          <span className="text-danger-text">−{d.deletions}</span>
        </span>
      ) : null}
    </div>
  );
}
