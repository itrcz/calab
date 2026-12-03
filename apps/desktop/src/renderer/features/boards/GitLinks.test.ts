// @vitest-environment jsdom
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { TaskGitLinkKind, TaskGitLinkSchema, TaskGitLinkState, type TaskGitLink } from '@calaba/protocol';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The task panel's «Git» section (ADR-0060 §4): row content per link kind and the safe open path.
const openExternal = vi.fn((_url: string) => Promise.resolve());
vi.mock('../../platform', () => ({ platform: { kind: 'web', app: { openExternal: (u: string) => openExternal(u), log: () => undefined } } }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });

const { GitLinkRow, GitSection, openGitLink } = await import('./GitLinks');
const { gitLinkView, splitGitLinks } = await import('../../lib/boards/git');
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

  it('shows pull requests and branches, folds the commits into one row', () => {
    useBoardsUi.setState({ gitCommitsOpen: false });
    const html = renderDom(createElement(GitSection, { taskId: 't1' }));
    expect(html).toContain('data-testid="git-commits-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>4</span>'); // the heading\u2019s total counter
    expect(html).toContain('org/app#1858');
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
