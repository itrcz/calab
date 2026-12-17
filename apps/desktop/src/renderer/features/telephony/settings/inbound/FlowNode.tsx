import { ChevronRight, ChevronUp, CornerDownRight, ListTree, PhoneOff, TriangleAlert, Users, type LucideIcon } from 'lucide-react';
import { memo, useEffect, type ReactNode } from 'react';
import { Avatar } from '../../../../components/Avatar';
import { Button, cx } from '../../../../components/ui';
import { t } from '../../../../i18n';
import { useMemberName, useWorkspaces } from '../../../../stores/workspaces';
import { formatDuration } from '../../../shell/voiceFormat';
import { GroupForm, MenuForm, type ExchangeLists } from '../Exchange';
import { pushTelSettings } from '../pages';
import { clearPromptError, usePromptUpload } from '../promptUpload';
import type { FlowGroup, FlowLink, FlowMenu, FlowNode, RefWhere } from './flowTree';

/*
 * The nodes of «Входящие звонки» (CBF-314 C6): a card per step — its icon, title and meta in a
 * 56 px head, its lines (a menu's keys, a group's fallback) under it, and on the desktop
 * «Изменить ›» that unfolds the existing form inside the card. The tree around them (nesting,
 * connectors) is InboundFlow's. A phone card is one button: its form opens as a screen.
 *
 * Unsaved input: a node's form, once opened, stays mounted (hidden) until it is saved, cancelled
 * or the page is left — opening another node hides it and keeps the draft; reopening shows it.
 */

/** The props every node shares; the callbacks are stable (InboundFlow). */
export interface NodeEnv {
  workspaceId: string;
  lists: ExchangeLists;
  phone: boolean;
  /** Desktop: «Изменить» / «Свернуть» of a node (its anchor key). */
  onToggle: (key: string) => void;
  /** Desktop: a node's form saved or cancelled — it closes and its draft goes. */
  onDone: (key: string) => void;
  /**
   * A reference's jump: to the node expanded elsewhere in the tree; one only in the lists under it
   * opens there (desktop: its form in «Все меню» / «Все группы»; phone: its form's screen).
   */
  onJump: (of: 'menu' | 'group', id: string, where: RefWhere) => void;
}

/** A card of the path: the head row, the lines, the unfolded form. */
export function NodeCard({
  anchor,
  icon: Icon,
  title,
  meta,
  lines,
  open,
  form,
  editable = true,
  phone,
  onToggle,
  onOpenScreen,
  warn = false,
  testId,
  well = false,
  clamp = true,
}: {
  anchor: string;
  icon: LucideIcon;
  title: ReactNode;
  meta?: ReactNode;
  lines?: ReactNode;
  open: boolean;
  /** The form, mounted while kept (null — none: never opened, or nothing to edit). */
  form: ReactNode;
  editable?: boolean;
  phone: boolean;
  onToggle: () => void;
  /** Phone: the node's form screen. */
  onOpenScreen: () => void;
  warn?: boolean;
  testId: string;
  /** The form is a page of cards (the company number, the hours): it sits on the grouped background. */
  well?: boolean;
  /** The title in at most two lines (names); off — wrapped in full (the week's hours: a cut would cut the meaning). */
  clamp?: boolean;
}): ReactNode {
  const head = (
    <>
      <Icon className={cx('size-4 shrink-0', warn ? 'text-[var(--color-yellow)]' : 'text-muted')} strokeWidth={1.75} aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-x-3 gap-y-0.5 mobile:flex-col mobile:items-start">
          <span className={cx('min-w-0 text-body font-medium [overflow-wrap:anywhere] mobile:max-w-full mobile:text-list', clamp && 'line-clamp-2')} data-flow-title>
            {title}
          </span>
          {meta ? <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-caption text-muted mobile:shrink">{meta}</span> : null}
        </span>
      </span>
    </>
  );
  if (phone) {
    return (
      <div
        className="relative overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)] has-[>button:enabled:active]:bg-[var(--color-fill-hover)]"
        data-flow-key={anchor}
        data-testid={testId}
      >
        {/* The whole card is the target (the button's ::after covers it); a reference in its lines is a link of its own above it. */}
        <button
          type="button"
          onClick={onOpenScreen}
          disabled={!editable}
          className={cx("flex w-full min-w-0 items-center gap-3 px-4 text-left after:absolute after:inset-0 after:content-['']", lines ? 'min-h-12 pb-1 pt-2' : 'min-h-14 py-2')}
        >
          {head}
          {editable ? <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden /> : null}
        </button>
        {lines ? <div className="flex w-full flex-col pb-2.5 pl-11 pr-4">{lines}</div> : null}
      </div>
    );
  }
  return (
    <div className="rounded-[var(--radius-card)] bg-[var(--color-card)]" data-flow-key={anchor} data-open={open || undefined} data-testid={testId}>
      <div className={cx('flex min-w-0 items-center gap-3 pl-3 pr-2', lines ? 'min-h-12 pb-1 pt-2' : 'min-h-14 py-2')}>
        {head}
        {editable ? (
          <Button variant="ghost" size="sm" onClick={onToggle} aria-expanded={open} data-testid="tel-flow-edit">
            {open ? t('tset.flow.collapse') : t('pbx.edit')}
            {open ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
          </Button>
        ) : null}
      </div>
      {lines ? <div className="flex flex-col pb-2.5 pl-10 pr-2">{lines}</div> : null}
      {form ? (
        <div hidden={!open} className={cx('border-t border-[var(--color-card-line)]', well && 'rounded-b-[var(--radius-card)] bg-[var(--color-sheet-pane)] px-3 pb-3 pt-3')} data-testid="tel-flow-form">
          {well ? <div className="flex flex-col gap-6">{form}</div> : form}
        </div>
      ) : null}
    </div>
  );
}

/** A line of a card: «1 → Группа «Отдел продаж»», «Ничего не нажал → …», a warning with «Выбрать…». */
export function Line({ lead, children, warn = false, action, testId }: { lead?: ReactNode; children: ReactNode; warn?: boolean; action?: ReactNode; testId?: string }): ReactNode {
  return (
    <span className={cx('relative flex min-h-8 min-w-0 items-center gap-2 text-body mobile:min-h-7 mobile:text-caption', warn ? 'text-fg' : 'text-muted')} data-testid={testId} data-warn={warn || undefined}>
      {/* In the gutter left of the lines: the keys and texts stay on one edge. */}
      {warn ? <TriangleAlert className="absolute -left-5 size-3.5 shrink-0 text-[var(--color-yellow)]" aria-hidden /> : null}
      {lead}
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
      {action}
    </span>
  );
}

/** A key of a menu as a keycap. */
const Key = ({ digit }: { digit: string }): ReactNode => (
  <kbd className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-[5px] bg-[var(--color-fill)] px-1 font-sans text-caption font-semibold tabular-nums text-fg">{digit}</kbd>
);

/** The name of a person's number: «Борис Петров (101)». */
function ExtName({ workspaceId, userId, number }: { workspaceId: string; userId: string; number: string }): ReactNode {
  const name = useMemberName(workspaceId, userId);
  return (
    <>
      <span className="text-fg">{name}</span> <span className="tabular-nums">({number})</span>
    </>
  );
}

/** Where a step leads, as words of a line (a menu, a group, a person, hang up, repeat, gone). */
export function LinkLabel({ link, env }: { link: FlowLink; env: NodeEnv }): ReactNode {
  switch (link.kind) {
    case 'hangup':
      return t('pbx.target.hangup');
    case 'repeat':
      return t('pbx.target.repeat');
    case 'missing':
      return <span className="text-danger-text">{t('tset.flow.missing')}</span>;
    case 'ext':
      return <ExtName workspaceId={env.workspaceId} userId={link.userId} number={link.number} />;
    case 'node': {
      const n = link.node;
      return <span className="text-fg">{n.kind === 'menu' ? t('tset.flow.menu', { name: n.name }) : t('tset.flow.group', { name: n.name })}</span>;
    }
    case 'ref': {
      const name = link.of === 'menu' ? t('tset.flow.menu', { name: link.name }) : t('tset.flow.group', { name: link.name });
      // Shown elsewhere in the tree: «(выше)» / «(ниже)» scrolls to it. Only in the lists: the link opens it (a chevron, no words).
      const where = link.where === 'list' ? null : t(link.where === 'above' ? 'tset.flow.above' : 'tset.flow.below');
      return (
        <button
          type="button"
          onClick={() => env.onJump(link.of, link.id, link.where)}
          // Above the phone card's own target (its ::after); a 44 px reach on a phone without a taller line.
          className="relative z-[1] rounded-[4px] text-left text-accent-text hover:underline mobile:-my-2.5 mobile:py-2.5"
          title={where ? undefined : t('tset.flow.inList')}
          data-testid="tel-flow-ref"
        >
          {name}
          {where ? ` (${where})` : <ChevronRight className="ml-0.5 inline size-3.5 align-[-2px]" aria-hidden />}
        </button>
      );
    }
  }
}

const isSimple = (l: FlowLink): boolean => l.kind === 'hangup' || l.kind === 'repeat';

/** A voice menu: its greeting, the keys (people, menus, groups; «repeat» and «hang up» in one line), «no key». */
export const MenuNode = memo(function MenuNode({ node, open, kept, env }: { node: FlowMenu; open: boolean; kept: boolean; env: NodeEnv }): ReactNode {
  const menu = env.lists.menus.find((m) => m.id === node.id);
  const pick = env.phone ? undefined : (
    <Button variant="secondary" size="sm" onClick={() => {
                  if (!open) env.onToggle(node.key);
                }} data-testid="tel-flow-pick">
      {t('tset.flow.pick')}
    </Button>
  );
  const simple = node.keys.filter((k) => isSimple(k.to));
  const lines = (
    <>
      {node.keys
        .filter((k) => !isSimple(k.to))
        .map((k) => (
          <Line key={k.digit} lead={<Key digit={k.digit} />} warn={k.to.kind === 'missing'} action={k.to.kind === 'missing' ? pick : undefined} testId={`tel-flow-key-${k.digit}`}>
            <span aria-hidden>→ </span>
            <LinkLabel link={k.to} env={env} />
          </Line>
        ))}
      {simple.length ? (
        <Line testId="tel-flow-keys-simple">
          {/* Spaced apart, no separator: a wrapped line never starts with a dot. */}
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {simple.map((k) => (
              <span key={k.digit} className="inline-flex items-center gap-1.5">
                <Key digit={k.digit} /> → <LinkLabel link={k.to} env={env} />
              </span>
            ))}
          </span>
        </Line>
      ) : null}
      <Line warn={node.noInput.kind === 'missing'} action={node.noInput.kind === 'missing' ? pick : undefined} testId="tel-flow-no-input">
        {t('tset.flow.noInput')} <LinkLabel link={node.noInput} env={env} />
        {node.dialExtensions ? <> · {t('tset.flow.dial')}</> : null}
      </Line>
    </>
  );
  return (
    <NodeCard
      anchor={node.key}
      icon={ListTree}
      title={t('tset.flow.menu', { name: node.name })}
      meta={
        node.hasPrompt ? (
          node.promptMs ? (
            t('tset.flow.prompt', { time: formatDuration(node.promptMs) })
          ) : null
        ) : (
          <span className="flex items-center gap-1 text-fg" data-testid="tel-flow-no-prompt">
            <TriangleAlert className="size-3.5 shrink-0 text-[var(--color-yellow)]" aria-hidden />
            {t('tset.flow.noPrompt')}
          </span>
        )
      }
      warn={node.warnings.length > 0}
      lines={lines}
      open={open}
      form={kept && menu ? <TreeMenuForm env={env} menuKey={node.key} menuId={node.id} /> : null}
      editable={!!menu}
      phone={env.phone}
      onToggle={() => env.onToggle(node.key)}
      onOpenScreen={() => pushTelSettings(`menu:${node.id}`)}
      testId="tel-flow-menu"
    />
  );
});

function TreeMenuForm({ env, menuKey, menuId }: { env: NodeEnv; menuKey: string; menuId: string }): ReactNode {
  const menu = env.lists.menus.find((m) => m.id === menuId);
  // A refusal of this menu's upload belongs to this form: closing it drops the line.
  useEffect(() => () => clearPromptError(usePromptUpload.getState().errMenu), []);
  if (!menu) return null;
  return <MenuForm key={menu.id} workspaceId={env.workspaceId} menu={menu} exts={env.lists.exts} groups={env.lists.groups} menus={env.lists.menus} onDone={() => env.onDone(menuKey)} />;
}

/** A group: its number, how it rings and who (avatars), the fallback. */
export const GroupNode = memo(function GroupNode({ node, open, kept, env }: { node: FlowGroup; open: boolean; kept: boolean; env: NodeEnv }): ReactNode {
  const group = env.lists.groups.find((g) => g.id === node.id);
  const missing = node.fallback?.to.kind === 'missing';
  const empty = node.warnings.some((w) => w.code === 'emptyGroup');
  const lines = (
    <>
      {empty ? (
        <Line warn testId="tel-flow-empty-group">
          {t('tset.flow.emptyGroup')}
        </Line>
      ) : null}
      {node.fallback ? (
        <Line
          warn={missing}
          action={
            missing && !env.phone ? (
              <Button variant="secondary" size="sm" onClick={() => {
                  if (!open) env.onToggle(node.key);
                }} data-testid="tel-flow-pick">
                {t('tset.flow.pick')}
              </Button>
            ) : undefined
          }
          testId="tel-flow-fallback"
        >
          {t('tset.flow.fallback', { sec: node.fallback.sec })} <LinkLabel link={node.fallback.to} env={env} />
        </Line>
      ) : (
        <Line testId="tel-flow-fallback">{t('tset.flow.noFallback')}</Line>
      )}
    </>
  );
  return (
    <NodeCard
      anchor={node.key}
      icon={Users}
      title={
        <>
          {t('tset.flow.group', { name: node.name })}
          {node.number ? <span className="font-normal text-muted tabular-nums"> · {node.number}</span> : null}
        </>
      }
      meta={
        <>
          <span className="shrink-0">{t(node.roundRobin ? 'tset.flow.roundRobin' : 'tset.flow.ringAll')}</span>
          <Members workspaceId={env.workspaceId} lists={env.lists} ids={node.members} />
        </>
      }
      warn={node.warnings.length > 0}
      lines={lines}
      open={open}
      form={kept && group ? <GroupForm workspaceId={env.workspaceId} group={group} exts={env.lists.exts} groups={env.lists.groups} menus={env.lists.menus} onDone={() => env.onDone(node.key)} /> : null}
      editable={!!group}
      phone={env.phone}
      onToggle={() => env.onToggle(node.key)}
      onOpenScreen={() => pushTelSettings(`group:${node.id}`)}
      testId="tel-flow-group"
    />
  );
});

/** Up to five members' avatars in their order, then «+N». */
function Members({ workspaceId, lists, ids }: { workspaceId: string; lists: ExchangeLists; ids: readonly string[] }): ReactNode {
  if (!ids.length) return null;
  const users = ids.map((id) => lists.exts.find((e) => e.id === id)?.userId ?? '').filter(Boolean);
  const shown = users.slice(0, 5);
  return (
    <span role="group" className="flex shrink-0 items-center pl-1" aria-label={t('tset.flow.members')} data-testid="tel-flow-members">
      {shown.map((u) => (
        <MemberFace key={u} workspaceId={workspaceId} userId={u} />
      ))}
      {users.length > shown.length ? <span className="pl-1.5 text-caption tabular-nums">+{users.length - shown.length}</span> : null}
    </span>
  );
}

function MemberFace({ workspaceId, userId }: { workspaceId: string; userId: string }): ReactNode {
  const name = useMemberName(workspaceId, userId);
  const fileId = useWorkspaces((s) => s.byId[workspaceId]?.members[userId]?.user?.avatarFileId ?? s.users[userId]?.avatarFileId ?? '');
  return (
    <span className="-ml-1 rounded-full ring-2 ring-[var(--color-card)] first:ml-0" title={name}>
      <Avatar userId={userId} name={name} size={20} {...(fileId ? { fileId } : {})} />
    </span>
  );
}

/** Any node of the tree. */
export function TreeNode({ node, open, kept, env }: { node: FlowNode; open: boolean; kept: boolean; env: NodeEnv }): ReactNode {
  return node.kind === 'menu' ? <MenuNode node={node} open={open} kept={kept} env={env} /> : <GroupNode node={node} open={open} kept={kept} env={env} />;
}

/**
 * The end of a branch that is not a node: a person, «hang up», a deleted target, or a reference —
 * a small card (the entry point's own destination; inside a node these are lines).
 */
export function LeafCard({ link, env, testId }: { link: FlowLink; env: NodeEnv; testId: string }): ReactNode {
  const icon = link.kind === 'missing' ? TriangleAlert : link.kind === 'hangup' ? PhoneOff : CornerDownRight;
  const Icon = icon;
  return (
    <div className={cx('flex min-h-11 min-w-0 items-center gap-3 rounded-[var(--radius-card)] bg-[var(--color-card)] py-2 pl-3 pr-3 text-body mobile:px-4')} data-testid={testId}>
      <Icon className={cx('size-4 shrink-0', link.kind === 'missing' ? 'text-[var(--color-yellow)]' : 'text-muted')} strokeWidth={1.75} aria-hidden />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <LinkLabel link={link} env={env} />
        {link.kind === 'missing' ? <span className="block text-caption text-muted">{t('pbx.target.missingHint')}</span> : null}
      </span>
    </div>
  );
}
