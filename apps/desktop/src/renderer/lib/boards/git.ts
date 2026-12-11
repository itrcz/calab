import { GitProvider, TaskGitLinkKind, TaskGitLinkState, type TaskGitLink } from '@calaba/protocol';
import type { MessageKey } from '../../i18n';

/**
 * Git links of a task on the client (ADR-0060 §4): how a link row looks — the kind glyph and its
 * tone (branch; PR open green / merged purple / closed grey; commit), the reference «repo#123» /
 * the branch / the short SHA — and the providers of the board's Git tab. Pure.
 */
export type GitGlyph = 'branch' | 'pr-open' | 'pr-draft' | 'pr-merged' | 'pr-closed' | 'commit';

export interface GitLinkView {
  glyph: GitGlyph;
  /** «org/app#42» (GitLab «org/app!42»), «org/app · feature/FNG-12-login», «org/app@1a2b3c4». */
  ref: string;
  title: string;
  /** The kind / state word for screen readers and the tooltip. */
  kind: MessageKey;
  state: MessageKey | null;
}

const PR_STATE: Record<'pr-open' | 'pr-draft' | 'pr-merged' | 'pr-closed', MessageKey> = { 'pr-open': 'git.open', 'pr-draft': 'git.draft', 'pr-merged': 'git.merged', 'pr-closed': 'git.closed' };

/** A pull / merge request's glyph: merged and closed win over the draft flag (a closed draft is closed). */
function prGlyph(l: Pick<TaskGitLink, 'state' | 'draft'>): 'pr-open' | 'pr-draft' | 'pr-merged' | 'pr-closed' {
  if (l.state === TaskGitLinkState.MERGED) return 'pr-merged';
  if (l.state === TaskGitLinkState.CLOSED) return 'pr-closed';
  return l.draft ? 'pr-draft' : 'pr-open';
}

/** «org/app#42»; a GitLab merge request is «org/app!42», as GitLab writes it. */
export const prRef = (l: Pick<TaskGitLink, 'provider' | 'repo' | 'ref'>): string => `${l.repo}${l.provider === GitProvider.GITLAB ? '!' : '#'}${l.ref}`;

/**
 * A pull request's reference split for a narrow row: the repository's own name (the owner / group
 * path dropped — the hover card has the full one) and «#42» / «!42», which never truncates. Pure.
 */
export function prRefParts(l: Pick<TaskGitLink, 'provider' | 'repo' | 'ref'>): { repo: string; num: string } {
  return { repo: l.repo.slice(l.repo.lastIndexOf('/') + 1), num: `${l.provider === GitProvider.GITLAB ? '!' : '#'}${l.ref}` };
}

export function gitLinkView(l: Pick<TaskGitLink, 'kind' | 'state' | 'repo' | 'ref' | 'title'> & Partial<Pick<TaskGitLink, 'provider' | 'draft'>>): GitLinkView {
  switch (l.kind) {
    case TaskGitLinkKind.PR: {
      const glyph = prGlyph({ state: l.state, draft: l.draft ?? false });
      return { glyph, ref: prRef({ provider: l.provider ?? GitProvider.UNSPECIFIED, repo: l.repo, ref: l.ref }), title: l.title, kind: 'git.pr', state: PR_STATE[glyph] };
    }
    case TaskGitLinkKind.COMMIT:
      return { glyph: 'commit', ref: `${l.repo}@${l.ref.slice(0, 7)}`, title: l.title, kind: 'git.commit', state: null };
    default:
      return { glyph: 'branch', ref: l.repo ? `${l.repo} · ${l.ref}` : l.ref, title: l.title && l.title !== l.ref ? l.title : '', kind: 'git.branch', state: null };
  }
}

/**
 * The «Git» section's order: pull requests, then branches, then the commits — one
 * collapsed group; the incoming order (newest first) stays inside each part. `flat` is the
 * section selector's shape — [kind, id, kind, id, …] pairs of primitives, so a zustand
 * `useShallow` selector over it compares element-wise and stays stable. Pure.
 */
export function splitGitLinks(flat: readonly (number | string)[]): { prs: string[]; branches: string[]; commits: string[] } {
  const prs: string[] = [];
  const branches: string[] = [];
  const commits: string[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const kind = flat[i];
    const id = flat[i + 1] as string;
    if (kind === TaskGitLinkKind.PR) prs.push(id);
    else if (kind === TaskGitLinkKind.COMMIT) commits.push(id);
    else branches.push(id);
  }
  return { prs, branches, commits };
}

/** The «PR / MR» block's order: open, drafts, merged, closed (newest first inside each, as the links come). */
const PR_RANK: Record<string, number> = { 'pr-open': 0, 'pr-draft': 1, 'pr-merged': 2, 'pr-closed': 3 };

/**
 * The ids of a task's pull / merge requests for the «PR / MR» block of the properties column, in
 * PR_RANK order; branches and commits stay in the «Git» section. A new array of primitives: the
 * caller's `useShallow` selector compares it element-wise. Pure.
 */
export function prIds(links: readonly Pick<TaskGitLink, 'id' | 'kind' | 'state' | 'draft'>[]): string[] {
  return links
    .filter((l) => l.kind === TaskGitLinkKind.PR)
    .map((l, i) => ({ id: l.id, rank: PR_RANK[prGlyph(l)] ?? 0, i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.id);
}

/**
 * The hover card's time line of a pull request: «смержен / закрыт N назад» by the link's last
 * change (the delivery that merged or closed it), «открыт N назад» by its first. Null without a
 * time. Pure.
 */
export function prWhen(l: Pick<TaskGitLink, 'state' | 'createdAt' | 'updatedAt'>): { key: MessageKey; at: NonNullable<TaskGitLink['createdAt']> } | null {
  if (l.state === TaskGitLinkState.MERGED || l.state === TaskGitLinkState.CLOSED) {
    const at = l.updatedAt ?? l.createdAt;
    return at ? { key: l.state === TaskGitLinkState.MERGED ? 'git.mergedAgo' : 'git.closedAgo', at } : null;
  }
  const at = l.createdAt ?? l.updatedAt;
  return at ? { key: 'git.openedAgo', at } : null;
}

/** Only web pages open from a link row (the server stores what the provider sent). */
export const isWebUrl = (url: string): boolean => /^https?:\/\/[^\s/]+/i.test(url);

export const GIT_PROVIDERS: ReadonlyArray<{ v: GitProvider; label: MessageKey }> = [
  { v: GitProvider.GITHUB, label: 'git.github' },
  { v: GitProvider.GITLAB, label: 'git.gitlab' },
  { v: GitProvider.GITEA, label: 'git.gitea' },
];

/** The provider's path segment of the webhook URL (server: `vcs.GitHub` / `GitLab` / `Gitea`). */
const PROVIDER_SLUG: Readonly<Record<number, string>> = { [GitProvider.GITHUB]: 'github', [GitProvider.GITLAB]: 'gitlab', [GitProvider.GITEA]: 'gitea' };

/**
 * The webhook address of a board, known before saving: `<origin>/api/git/boards/<boardId>/<provider>`
 * (the server builds the same from PUBLIC_APP_URL). `serverUrl` is the origin the client talks
 * to; '' when unknown (then the UI says «the address appears after saving»). After saving the
 * UI shows the server's own `url`.
 */
export function gitHookUrl(serverUrl: string, boardId: string, provider: GitProvider): string {
  const slug = PROVIDER_SLUG[provider];
  const origin = serverUrl.trim().replace(/\/+$/, '');
  if (!slug || !/^https?:\/\/[^\s/]+/i.test(origin)) return '';
  return `${origin}/api/git/boards/${boardId}/${slug}`;
}

/** A strong random webhook secret: 32 random bytes, base64url (43 characters; the server wants 16..256). */
export function generateGitSecret(random: (a: Uint8Array) => Uint8Array = (a) => crypto.getRandomValues(a)): string {
  const bytes = random(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** One numbered step of the connection guide; `copy` puts an inline «Скопировать» after the text. */
export interface GitStep {
  text: MessageKey;
  copy?: 'url' | 'secret';
}

const steps = (p: 'github' | 'gitlab' | 'gitea', n: number, copy: Record<number, 'url' | 'secret'>): GitStep[] =>
  Array.from({ length: n }, (_, i) => ({ text: `git.step.${p}.${i + 1}` as MessageKey, copy: copy[i + 1] }));

/** The guide per provider — field names as the provider's UI shows them; events = what the server parses. */
export const GIT_STEPS: Readonly<Record<number, ReadonlyArray<GitStep>>> = {
  [GitProvider.GITHUB]: steps('github', 7, { 2: 'url', 4: 'secret' }),
  [GitProvider.GITLAB]: steps('gitlab', 5, { 2: 'url', 3: 'secret' }),
  [GitProvider.GITEA]: steps('gitea', 6, { 2: 'url', 4: 'secret' }),
};

/** The last two steps, the same for every provider: how a task is linked, how to check it. */
export const GIT_STEPS_COMMON: ReadonlyArray<GitStep> = [{ text: 'git.step.link' }, { text: 'git.step.check' }];
