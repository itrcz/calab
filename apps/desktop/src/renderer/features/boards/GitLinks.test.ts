// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { GitProvider, TaskGitLinkKind, TaskGitLinkSchema, TaskGitLinkState, type TaskGitLink } from '@calaba/protocol';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The task panel's «Git» section (ADR-0060 §4): row content per link kind and the safe open path.
const openExternal = vi.fn((_url: string) => Promise.resolve());
vi.mock('../../platform', () => ({ platform: { kind: 'web', app: { openExternal: (u: string) => openExternal(u), log: () => undefined } } }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });

const { GitLinkRow, GitSection, PrCard, PrSection, openGitLink } = await import('./GitLinks');
const { gitLinkView, prIds, prRefParts, prWhen, splitGitLinks } = await import('../../lib/boards/git');
const { useAutomations } = await import('../../stores/automations');
const { useBoardsUi } = await import('../../stores/boardsUi');

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);
const link = (p: MessageInitShape<typeof TaskGitLinkSchema>): TaskGitLink =>
  create(TaskGitLinkSchema, { id: 'l', taskId: 't1', repo: 'org/app', url: 'https://github.com/org/app/pull/42', author: 'octocat', updatedAt: timestampFromMs(NOW - 3 * 3600_000), ...p });

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('gitLinkView', () => {
  it('PR: «repo#N», the state picks the glyph', () => {
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.OPEN, title: 'FNG-12 Login' }))).toMatchObject({ glyph: 'pr-open', ref: 'org/app#42', title: 'FNG-12 Login', state: 'git.open' });
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.MERGED })).glyph).toBe('pr-merged');
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.CLOSED })).glyph).toBe('pr-closed');
  });

  it('PR: a draft is its own glyph while open; GitLab writes «repo!N»', () => {
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.OPEN, draft: true }))).toMatchObject({ glyph: 'pr-draft', state: 'git.draft' });
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.MERGED, draft: true })).glyph).toBe('pr-merged');
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '7', state: TaskGitLinkState.OPEN, provider: GitProvider.GITLAB })).ref).toBe('org/app!7');
    expect(gitLinkView(link({ kind: TaskGitLinkKind.PR, ref: '7', state: TaskGitLinkState.OPEN, provider: GitProvider.GITEA })).ref).toBe('org/app#7');
  });

  it('commit: the short SHA; branch: its name, no title repeating it', () => {
    expect(gitLinkView(link({ kind: TaskGitLinkKind.COMMIT, ref: '1a2b3c4d5e6f', title: 'fix' }))).toMatchObject({ glyph: 'commit', ref: 'org/app@1a2b3c4' });
    expect(gitLinkView(link({ kind: TaskGitLinkKind.BRANCH, ref: 'feature/FNG-12', title: 'feature/FNG-12' }))).toMatchObject({ glyph: 'branch', ref: 'org/app · feature/FNG-12', title: '' });
  });
});

describe('GitLinkRow', () => {
  it('renders the kind, the reference, the title, the author and the relative time', () => {
    const html = renderToStaticMarkup(createElement(GitLinkRow, { link: link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.MERGED, title: 'FNG-12 Login' }), now: new Date(NOW) }));
    expect(html).toContain('data-glyph="pr-merged"');
    expect(html).toContain('org/app#42');
    expect(html).toContain('FNG-12 Login');
    expect(html).toContain('octocat');
    expect(html).toContain('aria-label="Pull request · смержен"');
    expect(html).toMatch(/3 часа назад|3 ч/);
    expect(html).not.toContain('data-testid="git-mention"');
  });

  it('a link that only mentions the task says so (CBF-315)', () => {
    const html = renderToStaticMarkup(createElement(GitLinkRow, { link: link({ kind: TaskGitLinkKind.COMMIT, ref: '8c0d1f3abc', title: 'merge main', mention: true }), now: new Date(NOW) }));
    expect(html).toContain('data-testid="git-mention"');
    expect(html).toContain('>упоминание</span>');
    const card = renderToStaticMarkup(createElement(PrCard, { link: link({ kind: TaskGitLinkKind.PR, ref: '1965', state: TaskGitLinkState.OPEN, mention: true }), now: new Date(NOW) }));
    expect(card).toContain('не запускает правила');
  });
});

describe('prIds', () => {
  it('pull requests only: open, drafts, merged, closed — the incoming order inside each', () => {
    const ls = [
      link({ id: 'm1', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.MERGED }),
      link({ id: 'b', kind: TaskGitLinkKind.BRANCH }),
      link({ id: 'c1', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.CLOSED }),
      link({ id: 'd1', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.OPEN, draft: true }),
      link({ id: 'o1', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.OPEN }),
      link({ id: 'x', kind: TaskGitLinkKind.COMMIT }),
      link({ id: 'o2', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.OPEN }),
      link({ id: 'm2', kind: TaskGitLinkKind.PR, state: TaskGitLinkState.MERGED }),
    ];
    expect(prIds(ls)).toEqual(['o1', 'o2', 'd1', 'm1', 'm2', 'c1']);
    expect(prIds([])).toEqual([]);
  });
});

describe('prRefParts', () => {
  it('the repository\u2019s own name and the number with the host\u2019s sign', () => {
    expect(prRefParts({ provider: GitProvider.GITHUB, repo: 'org/app', ref: '42' })).toEqual({ repo: 'app', num: '#42' });
    expect(prRefParts({ provider: GitProvider.GITLAB, repo: 'group/sub/api', ref: '7' })).toEqual({ repo: 'api', num: '!7' });
    expect(prRefParts({ provider: GitProvider.GITEA, repo: 'solo', ref: '1' })).toEqual({ repo: 'solo', num: '#1' });
  });
});

describe('prWhen', () => {
  it('open: since the first delivery; merged / closed: since the last', () => {
    const createdAt = timestampFromMs(NOW - 5 * 86400_000);
    const updatedAt = timestampFromMs(NOW - 3600_000);
    expect(prWhen(link({ kind: TaskGitLinkKind.PR, state: TaskGitLinkState.OPEN, createdAt, updatedAt }))).toEqual({ key: 'git.openedAgo', at: createdAt });
    expect(prWhen(link({ kind: TaskGitLinkKind.PR, state: TaskGitLinkState.MERGED, createdAt, updatedAt }))).toEqual({ key: 'git.mergedAgo', at: updatedAt });
    expect(prWhen(link({ kind: TaskGitLinkKind.PR, state: TaskGitLinkState.CLOSED, createdAt, updatedAt }))?.key).toBe('git.closedAgo');
    expect(prWhen(link({ kind: TaskGitLinkKind.PR, state: TaskGitLinkState.OPEN, updatedAt: undefined }))).toBeNull();
  });
});

describe('PrCard', () => {
  it('shows the title, the reference, the state, the author and the time; the size when stated', () => {
    const merged = link({ kind: TaskGitLinkKind.PR, ref: '42', state: TaskGitLinkState.MERGED, title: 'FNG-12 Login', createdAt: timestampFromMs(NOW - 86400_000), diff: { files: 5, additions: 120, deletions: 30 } });
    const html = renderToStaticMarkup(createElement(PrCard, { link: merged, now: new Date(NOW) }));
    expect(html).toContain('FNG-12 Login');
    expect(html).toContain('org/app#42');
    expect(html).toContain('смержен');
    expect(html).toContain('octocat');
    expect(html).toMatch(/смержен 3 часа назад/);
    expect(html).toContain('5 файлов');
    expect(html).toContain('+120');
    expect(html).toContain('−30');
    const bare = renderToStaticMarkup(createElement(PrCard, { link: link({ kind: TaskGitLinkKind.PR, ref: '7', state: TaskGitLinkState.OPEN, provider: GitProvider.GITLAB }), now: new Date(NOW) }));
    expect(bare).toContain('org/app!7');
    expect(bare).not.toContain('data-testid="pr-diff"');
  });
});

describe('splitGitLinks', () => {
  it('orders pull requests, branches, then commits, keeping each part\u2019s order', () => {
    const flat = [TaskGitLinkKind.PR, 'a', TaskGitLinkKind.BRANCH, 'b', TaskGitLinkKind.COMMIT, 'c', TaskGitLinkKind.PR, 'd'];
    expect(splitGitLinks(flat)).toEqual({ prs: ['a', 'd'], branches: ['b'], commits: ['c'] });
    expect(splitGitLinks([])).toEqual({ prs: [], branches: [], commits: [] });
  });
});

/** A client-side render of one element into a fresh host: zustand selectors read the live state. */
function renderDom(el: ReactElement): string {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  act(() => root.render(el));
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

describe('GitSection', () => {
  // One task\u2019s links: a merged PR, a branch and two commits — the PR and the branch stay the
  // section\u2019s face, the commits fold into one «Коммиты · 2» row until unfolded.
  const links = [
    link({ id: 'pr1', kind: TaskGitLinkKind.PR, ref: '1858', state: TaskGitLinkState.MERGED, title: 'Design doc: workspace and assets' }),
    link({ id: 'c1', kind: TaskGitLinkKind.COMMIT, ref: '803cec6aabb', title: 'Design doc: link the rollout tasks' }),
    link({ id: 'c2', kind: TaskGitLinkKind.COMMIT, ref: '7ccb62cceed', title: 'Design doc: file lifecycle' }),
    link({ id: 'b1', kind: TaskGitLinkKind.BRANCH, ref: 'feature/design-doc', title: 'feature/design-doc' }),
  ];

  beforeEach(() => {
    useAutomations.setState({ gitLinks: { t1: links } });
  });

  it('shows the branches, folds the commits into one row; pull requests are not here', () => {
    useBoardsUi.setState({ gitCommitsOpen: false });
    const html = renderDom(createElement(GitSection, { taskId: 't1' }));
    expect(html).toContain('data-testid="git-commits-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>3</span>'); // the heading\u2019s total counter: a branch and two commits
    expect(html).not.toContain('org/app#1858');
    expect(html).toContain('feature/design-doc');
    expect(html).not.toContain('803cec6'); // commits hidden
    expect(html).not.toContain('7ccb62c');
  });

  it('unfolds the commits: their rows appear under the group row', () => {
    useBoardsUi.setState({ gitCommitsOpen: true });
    const html = renderDom(createElement(GitSection, { taskId: 't1' }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('803cec6');
    expect(html).toContain('7ccb62c');
  });

  it('renders nothing without links', () => {
    useAutomations.setState({ gitLinks: { t1: [] } });
    expect(renderDom(createElement(GitSection, { taskId: 't1' }))).toBe('');
  });

  it('PrSection: the pull requests only, as their own block; nothing without them', () => {
    const html = renderDom(createElement(PrSection, { taskId: 't1' }));
    expect(html).toContain('data-testid="task-prs"');
    expect(html).toContain('#1858');
    expect(html).toContain('data-glyph="pr-merged"');
    expect(html).not.toContain('feature/design-doc');
    useAutomations.setState({ gitLinks: { t1: links.filter((l) => l.kind !== TaskGitLinkKind.PR) } });
    expect(renderDom(createElement(PrSection, { taskId: 't1' }))).toBe('');
  });
});

describe('PrSection fold (CBF-305)', () => {
  // Six pull requests of one task in the incoming (newest first) order: two merged, a draft, an
  // open one, a closed one and another open one — prIds unfolds them open, open, draft, merged,
  // merged, closed, so a folded block keeps the live ones and hides the settled ones.
  const prs = [
    link({ id: 'm1', kind: TaskGitLinkKind.PR, ref: '51', state: TaskGitLinkState.MERGED, title: 'Merged one' }),
    link({ id: 'd1', kind: TaskGitLinkKind.PR, ref: '52', state: TaskGitLinkState.OPEN, draft: true, title: 'Draft' }),
    link({ id: 'o1', kind: TaskGitLinkKind.PR, ref: '53', state: TaskGitLinkState.OPEN, title: 'Open one' }),
    link({ id: 'm2', kind: TaskGitLinkKind.PR, ref: '54', state: TaskGitLinkState.MERGED, title: 'Merged two' }),
    link({ id: 'c1', kind: TaskGitLinkKind.PR, ref: '55', state: TaskGitLinkState.CLOSED, title: 'Closed' }),
    link({ id: 'o2', kind: TaskGitLinkKind.PR, ref: '56', state: TaskGitLinkState.OPEN, title: 'Open two' }),
  ];
  let host: HTMLElement;
  let root: Root;

  const mount = (taskId: string): void => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(createElement(PrSection, { taskId })));
  };
  const rows = (): string[] => [...host.querySelectorAll('[data-testid="pr-link"]')].map((el) => el.getAttribute('data-glyph') ?? '');
  const toggle = (): HTMLElement => host.querySelector('[data-testid="pr-toggle"]') as HTMLElement;

  beforeEach(() => {
    useAutomations.setState({ gitLinks: { t1: prs } });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('more than three fold to the first three (open, open, draft) with «Ещё 3»', () => {
    mount('t1');
    expect(rows()).toEqual(['pr-open', 'pr-open', 'pr-draft']);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).toContain('Ещё 3');
    expect(host.textContent).not.toContain('Merged one');
    expect(host.textContent).not.toContain('Closed');
  });

  it('unfolds in place: every row in rank order and «Свернуть» under them', () => {
    mount('t1');
    act(() => toggle().click());
    expect(rows()).toEqual(['pr-open', 'pr-open', 'pr-draft', 'pr-merged', 'pr-merged', 'pr-closed']);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Свернуть');
  });

  it('folds back on the second click', () => {
    mount('t1');
    act(() => toggle().click());
    act(() => toggle().click());
    expect(rows()).toEqual(['pr-open', 'pr-open', 'pr-draft']);
    expect(toggle().textContent).toContain('Ещё 3');
  });

  it('three pull requests show as before, without a toggle', () => {
    useAutomations.setState({ gitLinks: { t1: prs.slice(0, 3) } });
    mount('t1');
    expect(rows()).toHaveLength(3);
    expect(toggle()).toBeNull();
  });

  it('another task starts folded again', () => {
    useAutomations.setState({ gitLinks: { t1: prs, t2: prs.slice(1) } });
    mount('t1');
    act(() => toggle().click());
    expect(rows()).toHaveLength(6);
    act(() => root.render(createElement(PrSection, { taskId: 't2' })));
    expect(rows()).toEqual(['pr-open', 'pr-open', 'pr-draft']);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });
});

describe('openGitLink', () => {
  beforeEach(() => openExternal.mockClear());

  it('opens web pages only', () => {
    openGitLink('https://gitlab.com/org/app/-/merge_requests/3');
    openGitLink('javascript:alert(1)');
    openGitLink('file:///etc/passwd');
    expect(openExternal.mock.calls.map((c) => c[0])).toEqual(['https://gitlab.com/org/app/-/merge_requests/3']);
  });
});
