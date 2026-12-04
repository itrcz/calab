import { timestampDate } from '@bufbuild/protobuf/wkt';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ConversationAccess, ConversationStatus, RemarkStatus, WorkspaceRole, type ConversationRemark } from '@calaba/protocol';
import { ChevronLeft, Ellipsis, Pause, Play } from 'lucide-react';
import { memo, useMemo, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { Avatar } from '../../components/Avatar';
import { confirmAction } from '../../components/Confirm';
import { Button, IconButton, Spinner, cx } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { fmt } from '../../lib/format';
import { mayManageRecordings } from '../../lib/permissions';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { menuBox, menuItem } from '../shell/menu';
import { StatusChip, timeLine } from './bits';
import { conversationKey, conversationSearchKey, conversationsKey } from './data';
import { toggleRemark, useRemarkAudio } from './remarkAudio';

/**
 * One conversation (ADR-0181 §5.6): when and how long, its people, the summary (only for a reader
 * of the whole conversation), the remarks — time, name, text — each played by a click (an
 * <audio>, never WebAudio). A partial participant sees the remarks they heard and a line saying
 * so; MANAGE_RECORDINGS alone sees the times. «…»: delete the audio / the conversation
 * (MANAGE_RECORDINGS; the server decides).
 */
export function ConversationDetail({ workspaceId, conversationId, remarkId, onBack }: { workspaceId: string; conversationId: string; remarkId: string; onBack: () => void }): ReactNode {
  const q = useQuery({ queryKey: conversationKey(conversationId), queryFn: ({ signal }) => api.conversations.get(conversationId, signal) });
  const me = useSession((s) => s.me?.user?.id ?? '');
  const roles = useMemberRoles(workspaceId, me);
  const guest = roles.some((r) => r.builtin === WorkspaceRole.GUEST);
  const canDelete = !guest && mayManageRecordings(roles);
  const c = q.data?.conversation;
  const remarks = q.data?.remarks;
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
          {c.summary ? (
            <section className="rounded-[var(--radius-card)] bg-hover/60 px-3 py-2" data-testid="conversation-summary">
              <h4 className="pb-1 text-caption font-semibold text-muted">{t('conv.summary')}</h4>
              <p className="selectable max-h-40 overflow-y-auto whitespace-pre-wrap text-body text-fg">{c.summary}</p>
            </section>
          ) : null}
          {c.access === ConversationAccess.TIMES ? null : remarks && remarks.length > 0 ? (
            <Virtuoso
              style={{ height: c.summary ? 'min(36vh, 300px)' : 'min(54vh, 460px)' }}
              data={remarks}
              {...(focus >= 0 ? { initialTopMostItemIndex: { index: focus, align: 'center' as const } } : {})}
              computeItemKey={(_i, r) => r.id}
              itemContent={(i, r) => <RemarkRow remark={r} conversationId={conversationId} workspaceId={workspaceId} focus={i === focus} audio={!c.audioDeleted} />}
            />
          ) : (
            <div className="grid min-h-24 place-items-center text-body text-muted">{t('conv.noRemarks')}</div>
          )}
        </>
      )}
    </div>
  );
}

const RemarkRow = memo(function RemarkRow({
  remark,
  conversationId,
  workspaceId,
  focus,
  audio,
}: {
  remark: ConversationRemark;
  conversationId: string;
  workspaceId: string;
  focus: boolean;
  audio: boolean;
}): ReactNode {
  const playing = useRemarkAudio((s) => s.playing === remark.id);
  const failed = useRemarkAudio((s) => s.failed === remark.id);
  const fileId = useWorkspaces((s) => (remark.userId ? s.byId[workspaceId]?.members[remark.userId]?.user?.avatarFileId || s.users[remark.userId]?.avatarFileId || '' : ''));
  const at = remark.startedAt ? timestampDate(remark.startedAt) : null;
  const playable = audio && remark.hasAudio;
  const text =
    remark.text ||
    (remark.status === RemarkStatus.PENDING ? t('conv.remarkPending') : remark.status === RemarkStatus.FAILED || remark.status === RemarkStatus.SKIPPED ? t('conv.remarkFailed') : '');
  return (
    <div className={cx('flex items-start gap-2 rounded-[var(--radius-row)] px-2 py-1.5', (focus || playing) && 'bg-accent/12')} data-testid="conversation-remark">
      {playable ? (
        <IconButton size="sm" label={playing ? t('conv.stop') : t('conv.play')} onClick={() => toggleRemark(conversationId, remark.id)} active={playing}>
          {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
        </IconButton>
      ) : (
        <span className="w-7 shrink-0" aria-hidden />
      )}
      <span className="w-12 shrink-0 pt-1 text-caption tabular-nums text-muted">{at ? fmt.time(at) : ''}</span>
      <span className="min-w-0 flex-1 pt-0.5">
        <span className="mr-1.5 text-caption font-semibold text-fg">
          {remark.userId ? <Avatar userId={remark.userId} name={remark.name} size={16} className="mr-1 align-middle" {...(fileId ? { fileId } : {})} /> : null}
          {remark.name}
        </span>
        <span className={cx('selectable break-words text-body', remark.text ? 'text-fg' : 'italic text-muted')}>{text}</span>
        {failed ? <span className="ml-1.5 text-caption text-danger-text">{t('conv.audioFailed')}</span> : null}
      </span>
    </div>
  );
});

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
