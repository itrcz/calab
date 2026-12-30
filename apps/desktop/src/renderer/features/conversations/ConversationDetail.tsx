import { timestampDate } from '@bufbuild/protobuf/wkt';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ConversationAccess, ConversationStatus, RemarkStatus, WorkspaceRole, type ConversationRemark, type RoomConversation } from '@calaba/protocol';
import { ChevronLeft, Ellipsis, EyeOff, Pause, Play } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { useShallow } from 'zustand/react/shallow';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { Avatar } from '../../components/Avatar';
import { confirmAction } from '../../components/Confirm';
import { Button, IconButton, Spinner, cx } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { fmt } from '../../lib/format';
import { useMobile } from '../../lib/mobile';
import { can, isPrivateObject, mayManageRecordings, roomPerms } from '../../lib/permissions';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { menuBox, menuItem } from '../shell/menu';
import { StatusChip, timeLine } from './bits';
import { conversationKey, conversationSearchKey, conversationsKey, remarkActions } from './data';
import { onRoomConversation } from './events';
import { conceal, hiddenRemarkOptions, reveal, useRevealed } from './hidden';
import { toggleRemark, useRemarkAudio } from './remarkAudio';

/**
 * One conversation (ADR-0181 §5.6): when and how long, its people, the summary (only for a reader
 * of the whole conversation), the remarks — time, name, text — each played by a click (an
 * <audio>, never WebAudio). A partial participant sees the remarks they heard and a line saying
 * so; MANAGE_RECORDINGS alone sees the times. «…»: delete the audio / the conversation
 * (MANAGE_RECORDINGS; the server decides). A hidden remark (ADR-0200 §7) comes without its text:
 * a plaque says who hid it, the workspace owner may open it (hidden.ts); the remark's «…» hides
 * or brings it back.
 */
export function ConversationDetail({ workspaceId, conversationId, remarkId, onBack }: { workspaceId: string; conversationId: string; remarkId: string; onBack: () => void }): ReactNode {
  const q = useQuery({ queryKey: conversationKey(conversationId), queryFn: ({ signal }) => api.conversations.get(conversationId, signal) });
  const me = useSession((s) => s.me?.user?.id ?? '');
  const roles = useMemberRoles(workspaceId, me);
  const guest = roles.some((r) => r.builtin === WorkspaceRole.GUEST);
  const canDelete = !guest && mayManageRecordings(roles);
  const phone = useMobile();
  const c = q.data?.conversation;
  const roomId = c?.roomId ?? '';
  // MANAGE_RECORDINGS in the room (computePermissions); a room not in the list (archived): my roles' own.
  const manage = useRooms((s) => {
    const room = s.byId[roomId];
    return !guest && (room ? can(roomPerms(roles, me, room), 'MANAGE_RECORDINGS') : mayManageRecordings(roles));
  });
  const privateRoom = useRooms((s) => isPrivateObject(s.byId[roomId]));
  const owner = useWorkspaces((s) => !!me && s.byId[workspaceId]?.ws.ownerId === me);
  const seesPrivate = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.ownerSeesPrivate);
  const closedRoom = privateRoom && !seesPrivate;
  useEffect(() => () => conceal(conversationId), [conversationId]); // an opened text dies with the view
  const remarks = q.data?.remarks;
  const listed = !!c && c.access !== ConversationAccess.TIMES && !!remarks && remarks.length > 0;
  // A phone has no room for a pinned summary: it scrolls away as the head of the remarks.
  const summaryScrolls = phone && listed;
  const focus = useMemo(() => (remarkId && remarks ? remarks.findIndex((r) => r.id === remarkId) : -1), [remarkId, remarks]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="conversation-detail">
      <div className="flex items-center gap-2">
        <Button size="md" variant="secondary" onClick={onBack} data-testid="conversation-back">
          <ChevronLeft className="size-4" aria-hidden />
          {t('conv.back')}
        </Button>
        <span className="flex-1" />
        {c && canDelete ? <DeleteMenu conversationId={conversationId} roomId={c.roomId} workspaceId={workspaceId} audio={!c.audioDeleted} onDeleted={onBack} /> : null}
      </div>
      {q.isPending ? (
        <div className="grid min-h-40 flex-1 place-items-center">
          <Spinner />
        </div>
      ) : q.isError || !c ? (
        <div className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 text-body text-muted">
          {t('conv.failedOne')}
          <Button size="sm" variant="secondary" onClick={() => void q.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-list font-semibold text-fg">{c.startedAt ? fmt.dayLabel(timestampDate(c.startedAt)) : ''}</h3>
              <span className="text-body tabular-nums text-muted">
                {c.startedAt ? timeLine(timestampDate(c.startedAt), c.endedAt ? timestampDate(c.endedAt) : null, Number(c.speechMs)) : ''}
              </span>
              <StatusChip status={c.status} access={c.access} />
              {c.audioDeleted ? <span className="text-caption text-muted">· {t('conv.audioGone')}</span> : null}
            </div>
            {c.access === ConversationAccess.PARTIAL ? <p className="text-caption text-muted">{t('conv.partialHint')}</p> : null}
            {c.access === ConversationAccess.TIMES ? <p className="text-caption text-muted">{t('conv.timesHint')}</p> : null}
            {c.status === ConversationStatus.PROCESSING || c.status === ConversationStatus.OPEN ? <p className="text-caption text-muted">{t('conv.processingHint')}</p> : null}
          </div>
          {c.summary && !summaryScrolls ? <Summary text={c.summary} /> : null}
          {c.access === ConversationAccess.TIMES ? null : remarks && remarks.length > 0 ? (
            <Virtuoso
              style={{ height: c.summary && !summaryScrolls ? 'min(36vh, 300px)' : 'min(54vh, 460px)' }}
              data={remarks}
              context={summaryScrolls ? c.summary : ''}
              components={LIST_PARTS}
              {...(focus >= 0 ? { initialTopMostItemIndex: { index: focus, align: 'center' as const } } : {})}
              computeItemKey={(_i, r) => r.id}
              itemContent={(i, r) => (
                <RemarkRow
                  remark={r}
                  conversationId={conversationId}
                  roomId={c.roomId}
                  workspaceId={workspaceId}
                  focus={i === focus}
                  audio={!c.audioDeleted}
                  guest={guest}
                  mine={!!me && r.userId === me}
                  manage={manage}
                  owner={owner}
                  closedRoom={closedRoom}
                />
              )}
            />
          ) : (
            <div className="grid min-h-24 place-items-center text-body text-muted">{t('conv.noRemarks')}</div>
          )}
        </>
      )}
      <RevealKeeper conversationId={conversationId} />
    </div>
  );
}

function Summary({ text }: { text: string }): ReactNode {
  return (
    <section className="rounded-[var(--radius-card)] bg-hover/60 px-3 py-2" data-testid="conversation-summary">
      <h4 className="pb-1 text-caption font-semibold text-muted">{t('conv.summary')}</h4>
      <p className="selectable max-h-40 overflow-y-auto whitespace-pre-wrap text-body text-fg mobile:max-h-none">{text}</p>
    </section>
  );
}

/** The summary as the head of the list (phone); the list's context is its text, '' = none. */
function SummaryHeader({ context }: { context?: string }): ReactNode {
  return context ? (
    <div className="pb-2">
      <Summary text={context} />
    </div>
  ) : null;
}

const LIST_PARTS = { Header: SummaryHeader };

const RemarkRow = memo(function RemarkRow({
  remark,
  conversationId,
  roomId,
  workspaceId,
  focus,
  audio,
  guest,
  mine,
  manage,
  owner,
  closedRoom,
}: {
  remark: ConversationRemark;
  conversationId: string;
  roomId: string;
  workspaceId: string;
  focus: boolean;
  audio: boolean;
  guest: boolean;
  mine: boolean;
  manage: boolean;
  owner: boolean;
  closedRoom: boolean;
}): ReactNode {
  const playing = useRemarkAudio((s) => s.playing === remark.id);
  const failed = useRemarkAudio((s) => s.failed === remark.id);
  const fileId = useWorkspaces((s) => (remark.userId ? s.byId[workspaceId]?.members[remark.userId]?.user?.avatarFileId || s.users[remark.userId]?.avatarFileId || '' : ''));
  const at = remark.startedAt ? timestampDate(remark.startedAt) : null;
  const playable = audio && remark.hasAudio && !remark.hidden;
  const actions = remarkActions({ guest, mine, manage, owner, closedRoom }, remark.hidden);
  const text =
    remark.text ||
    (remark.status === RemarkStatus.PENDING ? t('conv.remarkPending') : remark.status === RemarkStatus.FAILED || remark.status === RemarkStatus.SKIPPED ? t('conv.remarkFailed') : '');
  return (
    // Desktop: play · time · name and text · «…» in a line. Phone: play · name · time · «…», the text under them full width.
    <div
      className={cx(
        'group flex items-start gap-2 rounded-[var(--radius-row)] px-2 py-1.5 mobile:grid mobile:grid-cols-[auto_minmax(0,1fr)_auto_auto] mobile:items-center mobile:gap-y-0.5',
        (focus || playing) && 'bg-accent/12',
      )}
      data-remark
      data-testid="conversation-remark"
    >
      {playable ? (
        <IconButton
          size="sm"
          label={playing ? t('conv.stop') : t('conv.play')}
          onClick={() => toggleRemark(conversationId, remark.id)}
          active={playing}
          className="mobile:col-start-1 mobile:row-start-1"
        >
          {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
        </IconButton>
      ) : (
        <span className="w-7 shrink-0 mobile:col-start-1 mobile:row-start-1 mobile:w-11" aria-hidden />
      )}
      <span className="w-12 shrink-0 pt-1 text-caption tabular-nums text-muted mobile:col-start-3 mobile:row-start-1 mobile:w-auto mobile:pt-0">{at ? fmt.time(at) : ''}</span>
      <span className="min-w-0 flex-1 pt-0.5 mobile:contents">
        <span className="mr-1.5 text-caption font-semibold text-fg mobile:col-start-2 mobile:row-start-1 mobile:mr-0 mobile:truncate">
          {remark.userId ? <Avatar userId={remark.userId} name={remark.name} size={16} className="mr-1 align-middle" {...(fileId ? { fileId } : {})} /> : null}
          {remark.name}
        </span>
        <span className="mobile:col-span-full mobile:row-start-2 mobile:block mobile:min-w-0">
          {remark.hidden ? (
            <HiddenText remark={remark} conversationId={conversationId} mayReveal={actions.reveal} />
          ) : (
            <span className={cx('selectable break-words text-body', remark.text ? 'text-fg' : 'italic text-muted')}>{text}</span>
          )}
          {failed ? <span className="ml-1.5 text-caption text-danger-text">{t('conv.audioFailed')}</span> : null}
        </span>
      </span>
      {actions.hide || actions.unhide ? (
        <RemarkMenu conversationId={conversationId} roomId={roomId} workspaceId={workspaceId} remarkId={remark.id} hidden={remark.hidden} />
      ) : null}
    </div>
  );
});

/**
 * In place of a hidden remark's text: who hid it and when. A button («Показать») for the workspace
 * owner only; the opened text shows under it (read from its own query, RevealKeeper).
 */
function HiddenText({ remark, conversationId, mayReveal }: { remark: ConversationRemark; conversationId: string; mayReveal: boolean }): ReactNode {
  const open = useRevealed((s) => s.ids.has(remark.id)) && mayReveal;
  const q = useQuery({ ...hiddenRemarkOptions(conversationId, remark.id), enabled: false });
  const at = remark.hiddenAt ? timestampDate(remark.hiddenAt) : null;
  const who = remark.hiddenByName ? t('conv.hiddenBy', { name: remark.hiddenByName }) : t('conv.hidden');
  const text = open ? q.data?.remark?.text : undefined;
  // The row grows downwards: after «Показать» the whole of it (who hid it and the text) is brought into view.
  const opened = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (text !== undefined) opened.current?.closest('[data-remark]')?.scrollIntoView({ block: 'nearest' });
  }, [text]);
  // Wraps rather than truncates: who hid it must read in full on a phone.
  const plaque = (
    <span className="inline-flex min-w-0 max-w-full items-start gap-1.5 rounded-[var(--radius-card)] bg-hover px-2 py-0.5 text-left text-caption text-muted" data-testid="conversation-remark-hidden">
      <EyeOff className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {who}
        {at ? <span className="whitespace-nowrap"> · {fmt.dateTime(at, 'short')}</span> : null}
      </span>
    </span>
  );
  return (
    <>
      {mayReveal && !open ? (
        // «Показать» sits beside the plaque, not on its fill: accent text there is below 4.5:1.
        <button
          type="button"
          className="relative inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-[var(--radius-card)] align-middle mobile:after:absolute mobile:after:inset-x-0 mobile:after:-inset-y-3 mobile:after:content-['']"
          onClick={() => reveal(conversationId, remark.id)}
          data-inline-target
          data-testid="conversation-remark-reveal"
        >
          {plaque}
          <span className="shrink-0 text-caption font-semibold text-accent-text">{t('conv.show')}</span>
        </button>
      ) : (
        <span className="inline-flex max-w-full align-middle">{plaque}</span>
      )}
      {open ? (
        <span ref={opened} className="mt-1 block rounded-[var(--radius-row)] bg-hover/60 px-2 py-1" data-testid="conversation-remark-revealed">
          {text !== undefined ? (
            <>
              <span className="selectable block break-words text-body text-fg">{text}</span>
              <span className="block text-caption text-muted">{t('conv.onlyYou')}</span>
            </>
          ) : (
            <Spinner className="size-4" />
          )}
        </span>
      ) : null}
    </>
  );
}

/** «…» of a remark: hide it or bring it back, with a confirmation. */
function RemarkMenu({ conversationId, roomId, workspaceId, remarkId, hidden }: { conversationId: string; roomId: string; workspaceId: string; remarkId: string; hidden: boolean }): ReactNode {
  const run = async (): Promise<void> => {
    const ok = hidden
      ? await confirmAction(t('conv.unhideTitle'), t('conv.unhideText'), t('conv.unhide'), 'primary')
      : await confirmAction(t('conv.hideTitle'), t('conv.hideText'), t('conv.hide'), 'primary');
    if (!ok) return;
    try {
      await (hidden ? api.conversations.unhideRemark(conversationId, remarkId) : api.conversations.hideRemark(conversationId, remarkId));
    } catch (e) {
      toast.fail(e);
      return;
    }
    // What the event does, without waiting for it.
    onRoomConversation({ workspaceId, roomId, conversation: { id: conversationId }, remarksChanged: true } as RoomConversation);
  };
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton
          size="sm"
          label={t('conv.remarkActions')}
          className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 mobile:col-start-4 mobile:row-start-1 mobile:opacity-100"
          data-testid="conversation-remark-actions"
        >
          <Ellipsis className="size-4" />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content align="end" sideOffset={6} collisionPadding={16} className={menuBox}>
          <Dropdown.Item className={menuItem} onSelect={() => void run()}>
            {hidden ? t('conv.unhide') : t('conv.hide')}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

function DeleteMenu({ conversationId, roomId, workspaceId, audio, onDeleted }: { conversationId: string; roomId: string; workspaceId: string; audio: boolean; onDeleted: () => void }): ReactNode {
  const qc = useQueryClient();
  const run = async (audioOnly: boolean): Promise<void> => {
    const ok = audioOnly
      ? await confirmAction(t('conv.deleteAudioTitle'), t('conv.deleteAudioText'), t('conv.deleteAudio'))
      : await confirmAction(t('conv.deleteTitle'), t('conv.deleteText'), t('conv.delete'));
    if (!ok) return;
    try {
      await api.conversations.remove(conversationId, audioOnly);
    } catch (e) {
      toast.fail(e);
      return;
    }
    toast.success(audioOnly ? t('conv.audioDeleted') : t('conv.deleted'));
    void qc.invalidateQueries({ queryKey: conversationsKey(roomId) });
    void qc.invalidateQueries({ queryKey: conversationSearchKey(workspaceId) });
    if (audioOnly) void qc.invalidateQueries({ queryKey: conversationKey(conversationId) });
    else {
      qc.removeQueries({ queryKey: conversationKey(conversationId) });
      onDeleted();
    }
  };
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton label={t('conv.actions')} data-testid="conversation-actions">
          <Ellipsis className="size-4" />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content align="end" sideOffset={6} collisionPadding={16} className={menuBox}>
          {audio ? (
            <Dropdown.Item className={menuItem} onSelect={() => void run(true)}>
              {t('conv.deleteAudio')}
            </Dropdown.Item>
          ) : null}
          <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void run(false)}>
            {t('conv.delete')}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** Requests and holds the texts opened in a conversation; renders nothing. */
export function RevealKeeper({ conversationId }: { conversationId: string }): ReactNode {
  const ids = useRevealed(useShallow((s) => [...s.ids].filter(([, c]) => c === conversationId).map(([r]) => r)));
  return ids.map((id) => <Keep key={id} conversationId={conversationId} remarkId={id} />);
}

function Keep({ conversationId, remarkId }: { conversationId: string; remarkId: string }): null {
  const { error } = useQuery({ ...hiddenRemarkOptions(conversationId, remarkId), notifyOnChangeProps: ['error'] });
  useEffect(() => {
    if (!error) return;
    toast.fail(error);
    conceal(conversationId, remarkId);
  }, [error, conversationId, remarkId]);
  return null;
}
