import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { TaskGitLink, TaskRelease } from '@calaba/protocol';
import { ChevronRight, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, Rocket } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import { gitLinkView, isWebUrl, splitGitLinks, type GitGlyph } from '../../lib/boards/git';
import { pipelineUrl, releaseLabel } from '../../lib/boards/releases';
import { fmt } from '../../lib/format';
import { isSafeHref } from '../../lib/markdown/parse';
import { platform } from '../../platform';
import { gitLinksOf, useAutomations } from '../../stores/automations';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';

/**
 * Git links of a task (ADR-0060 §4, docs/08 «Доски»): the panel's «Git» section under the
 * attachments — one row per branch / pull request / commit that mentions the task key, newest
 * first; a click opens it in the browser (the same safe path as links in messages: http(s) only,
 * through the main process). The kanban card shows the counter `⎇ N` as its own leaf.
 */
export function GitSection({ taskId }: { taskId: string }): ReactNode {
  const flat = useAutomations(useShallow((s) => gitLinksOf(s, taskId).flatMap((l) => [l.kind, l.id] as const)));
  const g = splitGitLinks(flat);
  const n = g.prs.length + g.branches.length + g.commits.length;
  if (n === 0) return null;
  return (
    <section className="flex flex-col gap-0.5" aria-label={t('git.section')} data-testid="task-git">
      <h3 className="flex items-center gap-1.5 pb-1 text-caption font-semibold text-muted">
        <GitBranch className="size-3.5" aria-hidden /> {t('git.section')}
        <span className="font-normal tabular-nums">{n}</span>
      </h3>
      {g.prs.map((id) => (
        <GitLinkLine key={id} taskId={taskId} id={id} />
      ))}
      {g.branches.map((id) => (
        <GitLinkLine key={id} taskId={taskId} id={id} />
      ))}
      {g.commits.length > 0 ? <CommitsGroup taskId={taskId} ids={g.commits} /> : null}
    </section>
  );
}

const GitLinkLine = memo(function GitLinkLine({ taskId, id }: { taskId: string; id: string }): ReactNode {
  const link = useAutomations((s) => gitLinksOf(s, taskId).find((l) => l.id === id));
  return link ? <GitLinkRow link={link} /> : null;
});

/**
 * The section's commits: pull requests and branches are the section's face; the commit
 * flow folds into one «Коммиты · N» row — a click unfolds the commit lines under it (remembered,
 * like the section collapse flags). A click on a line still opens it in the browser.
 */
function CommitsGroup({ taskId, ids }: { taskId: string; ids: readonly string[] }): ReactNode {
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
              <GitLinkLine taskId={taskId} id={id} />
            </div>
          ))
        : null}
    </>
  );
}

const GLYPH: Record<GitGlyph, { Icon: typeof GitBranch; className: string }> = {
  branch: { Icon: GitBranch, className: 'text-muted' },
  'pr-open': { Icon: GitPullRequest, className: 'text-[var(--color-green-text)]' },
  'pr-merged': { Icon: GitMerge, className: 'text-[#bf5af2]' },
  'pr-closed': { Icon: GitPullRequestClosed, className: 'text-faint' },
  commit: { Icon: GitCommitHorizontal, className: 'text-muted' },
};

export function openGitLink(url: string): void {
  if (isWebUrl(url) && isSafeHref(url)) void platform.app.openExternal(url);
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
      <button key={r.releaseId} type="button" onClick={() => openGitLink(url)} title={t('git.openLink', { url })} className={className} data-testid="prop-release">
        {body}
      </button>
    ) : (
      <span key={r.releaseId} className={className} data-testid="prop-release">
        {body}
      </span>
    );
  });
}

/** One link: kind glyph, «repo#123» / branch / short SHA, title, author, relative time. */
export function GitLinkRow({ link, now }: { link: TaskGitLink; now?: Date }): ReactNode {
  const v = gitLinkView(link);
  const g = GLYPH[v.glyph];
  const at = link.updatedAt ?? link.createdAt;
  const when = at ? timestampDate(at) : null;
  const kind = v.state ? `${t(v.kind)} · ${t(v.state)}` : t(v.kind);
  return (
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
      {link.author ? <span className="max-w-24 shrink-0 truncate text-caption text-muted">{link.author}</span> : null}
      {when ? (
        <span className="shrink-0 text-caption tabular-nums text-faint" title={fmt.full(when)}>
          {fmt.relative(when, now)}
        </span>
      ) : null}
    </button>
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
