import * as Popover from '../../components/radix/popover';
import { Avatar } from '../../components/Avatar';
import { ProfileTarget } from '../../components/ProfileTarget';
import { Button, IconButton, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import type { PickerGroup } from '../../components/picker/pickerModel';
import { ChoiceMenu, type Choice } from '../boards/menus';
import { MemberAvatar } from '../boards/menus';
import { nameOf } from '../people/members';
import { searchOf } from '../people/memberPickItems';
import { popoverBox } from '../shell/menu';
import { Bell, BellOff, Plus, X } from 'lucide-react';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { canStructure } from '../../lib/wiki/tree';
import { MAX_SUBSCRIBERS, setSubscribed } from '../../services/wiki';
import { myUserId } from '../../stores/session';
import { useMemberName, useWorkspaces } from '../../stores/workspaces';
import { useWiki } from '../../stores/wiki';
import { useWikiUi } from '../../stores/wikiUi';

/**
 * The page's subscription bell (CBF-303): the header's «Уведомления об изменениях» popover —
 * the subscribers (avatars; ✕ for who may remove them), «Подписаться» / «Отписаться» for me and
 * «Подписать…» (the member picker; the server refuses a member who does not see the page).
 * Subscribed: the bell is filled with the accent. The phone opens the same panel as a dialog
 * (Dialogs.tsx).
 */

/** The bell button of the desktop header. */
export function SubscriberBell({ pageId }: { pageId: string }): ReactNode {
  useLocale();
  const ids = useWiki(useShallow((s) => s.subscribers[pageId] ?? NONE));
  const loaded = useWiki((s) => s.subscribers[pageId] !== undefined);
  const on = loaded && ids.includes(myUserId());
  return (
    <Popover.Root modal={false}>
      <Popover.Trigger asChild>
        <IconButton label={t('wiki.subs.bell')} data-testid="wiki-subs-bell" data-on={on ? 'true' : 'false'}>
          <Bell className={cx('size-4', on && 'text-accent-text')} aria-hidden />
        </IconButton>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={16} aria-label={t('wiki.subs.title')} className={cx(popoverBox, 'w-[320px] p-3')}>
          <SubscribersPanel pageId={pageId} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const NONE: readonly string[] = [];

/** The phone header's bell: opens the panel as a dialog (Dialogs.tsx). */
export function SubscriberBellButton({ pageId }: { pageId: string }): ReactNode {
  useLocale();
  const ids = useWiki(useShallow((s) => s.subscribers[pageId] ?? NONE));
  const loaded = useWiki((s) => s.subscribers[pageId] !== undefined);
  const on = loaded && ids.includes(myUserId());
  return (
    <IconButton
      tip={false}
      bar
      label={t('wiki.subs.bell')}
      onClick={() => useWikiUi.getState().openDialog({ kind: 'subscribers', pageId })}
      data-testid="phone-wiki-subs-bell"
      data-on={on ? 'true' : 'false'}
    >
      <Bell className={cx('size-5', on && 'text-accent-text')} aria-hidden />
    </IconButton>
  );
}

/** The panel both the desktop popover and the phone dialog show. */
export function SubscribersPanel({ pageId }: { pageId: string }): ReactNode {
  useLocale();
  const page = useWiki((s) => s.pages[pageId]);
  const ids = useWiki(useShallow((s) => s.subscribers[pageId] ?? NONE));
  const loaded = useWiki((s) => s.subscribers[pageId] !== undefined);
  const me = myUserId();
  const on = ids.includes(me);
  const structure = !!page && canStructure(page, me);
  const workspaceId = page?.workspaceId ?? '';
  const full = ids.length >= MAX_SUBSCRIBERS;
  return (
    <div className="flex flex-col gap-2" data-testid="wiki-subs">
      <div>
        <h2 className="text-body font-semibold">{t('wiki.subs.title')}</h2>
        <p className="mt-0.5 text-caption text-muted">{t('wiki.subs.hint')}</p>
      </div>
      <div className="flex flex-wrap gap-1" data-testid="wiki-subs-list">
        {loaded && !ids.length ? <p className="text-caption text-muted">{t('wiki.subs.empty')}</p> : null}
        {ids.map((u) => (
          <SubscriberChip key={u} workspaceId={workspaceId} pageId={pageId} userId={u} removable={u === me || structure} />
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        {on ? (
          <Button variant="secondary" size="sm" onClick={() => void setSubscribed(pageId, me, false)} data-testid="wiki-subs-off">
            <BellOff className="size-3.5" aria-hidden />
            {t('wiki.subs.unsubscribe')}
          </Button>
        ) : (
          <Button size="sm" disabled={full} onClick={() => void setSubscribed(pageId, me, true)} data-testid="wiki-subs-on">
            <Bell className="size-3.5" aria-hidden />
            {t('wiki.subs.subscribe')}
          </Button>
        )}
        {full && !on ? <p className="text-caption text-muted">{t('wiki.subs.max')}</p> : null}
        <SubscriberMenu workspaceId={workspaceId} pageId={pageId} value={ids} disabled={full} />
      </div>
    </div>
  );
}

/** One subscriber: the avatar and the name; ✕ for who may remove them. */
const SubscriberChip = memo(function SubscriberChip({ workspaceId, pageId, userId, removable }: { workspaceId: string; pageId: string; userId: string; removable: boolean }): ReactNode {
  const name = useMemberName(workspaceId, userId);
  return (
    <span className="group/w inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-full border border-line pl-0.5 pr-2 mobile:h-8 mobile:max-w-full" data-testid="wiki-subs-chip" data-user={userId}>
      <ProfileTarget userId={userId} name={name} workspaceId={workspaceId} tabbable className="inline-flex min-w-0 items-center gap-1.5 rounded-full text-left">
        {/* The avatar's fallback initial is decoration: the button's name is «Открыть профиль …»
            and must contain all its visible text (axe label-content-name-mismatch). */}
        <span aria-hidden className="inline-flex shrink-0">
          <MemberAvatar workspaceId={workspaceId} userId={userId} size={22} />
        </span>
        <span className="min-w-0 truncate text-control">{name}</span>
      </ProfileTarget>
      {removable ? (
        <button
          type="button"
          aria-label={t('boards.removeWatcher', { name })}
          onClick={() => void setSubscribed(pageId, userId, false)}
          className="-mr-1 grid size-5 shrink-0 place-items-center rounded-full text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/w:opacity-100 mobile:opacity-100"
          data-testid="wiki-subs-remove"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </span>
  );
});

/** The member picker behind «Подписать…». */
function SubscriberMenu({ workspaceId, pageId, value, disabled }: { workspaceId: string; pageId: string; value: readonly string[]; disabled: boolean }): ReactNode {
  const [open, setOpen] = useState(false);
  // Only while open: a closed menu must not re-render on presence changes.
  const members = useWorkspaces((s) => (open ? s.byId[workspaceId]?.members : undefined));
  const groups = useMemo((): Array<PickerGroup<Choice>> => {
    const me = myUserId();
    const list = Object.values(members ?? {})
      .filter((m) => !!m.user && !m.user.isBot)
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const person = (id: string, name: string, fileId: string): Choice => {
      const on = value.includes(id);
      return {
        id,
        ...searchOf(members, id, id === me ? [t('people.you'), t('boards.me')] : []),
        label: name,
        icon: <Avatar userId={id} name={name} {...(fileId ? { fileId } : {})} size={20} />,
        checked: on,
        ...(disabled && !on ? { disabled: true, note: t('wiki.subs.max') } : {}),
      };
    };
    const chosen = list.filter((m) => value.includes(m.user?.id ?? '')).map((m) => person(m.user?.id ?? '', nameOf(m), m.user?.avatarFileId ?? ''));
    const others = list.filter((m) => !value.includes(m.user?.id ?? '')).map((m) => person(m.user?.id ?? '', nameOf(m), m.user?.avatarFileId ?? ''));
    return [
      { id: 'chosen', label: '', items: chosen },
      { id: 'members', label: t('boards.members'), items: others },
    ];
  }, [members, value, disabled]);
  return (
    <ChoiceMenu
      open={open}
      onOpenChange={setOpen}
      multi
      width={300}
      groups={groups}
      onPick={(c) => void setSubscribed(pageId, c.id, !c.checked)}
      placeholder={t('wiki.subs.menu')}
      label={t('wiki.subs.add')}
      testId="wiki-subs-menu"
    >
      <Button variant="secondary" size="sm" disabled={disabled} data-testid="wiki-subs-add">
        <Plus className="size-3.5" aria-hidden />
        {t('wiki.subs.add')}
      </Button>
    </ChoiceMenu>
  );
}
