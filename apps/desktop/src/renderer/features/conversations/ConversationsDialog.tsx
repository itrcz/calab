import { useInfiniteQuery } from '@tanstack/react-query';
import { Search, Sparkles } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { useShallow } from 'zustand/react/shallow';
import { Avatar } from '../../components/Avatar';
import { Button, Input, Modal, Select, Spinner, cx } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { fmt } from '../../lib/format';
import { useRooms } from '../../stores/rooms';
import { memberName, useMemberName, useWorkspaces } from '../../stores/workspaces';
import { Snippet } from '../search/hitParts';
import { AskPanel } from './AskPanel';
import { ConversationDetail } from './ConversationDetail';
import {
  NO_CONV_FILTERS,
  askParams,
  conversationSearchKey,
  conversationsKey,
  filterParams,
  hasConversations,
  rowOfConversation,
  rowOfHit,
  useRagAvailable,
  usesSearch,
  withDays,
  type AskParams,
  type ConvFilters,
  type ConvRow,
  type ListItem,
} from './data';
import { stopRemark } from './remarkAudio';
import { StatusChip, timeLine } from './bits';

/**
 * «Переговоры» (ADR-0181 §5.6, docs/08 «Переговоры»): the conversations of a permanent voice room
 * recorded continuously — a wide dialog (a sheet on phones). The list by days: time, length,
 * people, status and the start of the summary; filters — text, dates, a person, the room («Все
 * комнаты» searches the whole workspace). A row opens the conversation (ConversationDetail): its
 * summary and remarks, each playable. What the caller reads is the server's rule (participants
 * see what they heard, VIEW_CONVERSATIONS everything); the list pages as it scrolls. Where RAG
 * runs (rag_available, ADR-0186 §6) «Спросить» asks the workspace's AI the text of the search
 * field with the same filters: the answer with its citations and sources (AskPanel) takes the
 * list's place until closed or until the field holds another text.
 */
export default function ConversationsDialog({
  workspaceId,
  roomId,
  conversationId,
  remarkId,
  onClose,
}: {
  workspaceId: string;
  roomId?: string | undefined;
  conversationId?: string | undefined;
  remarkId?: string | undefined;
  onClose: () => void;
}): ReactNode {
  const [filters, setFilters] = useState<ConvFilters>(() => ({ ...NO_CONV_FILTERS, room: roomId ?? '' }));
  const [open, setOpen] = useState<{ id: string; remark: string } | null>(conversationId ? { id: conversationId, remark: remarkId ?? '' } : null);
  const [ask, setAsk] = useState<AskParams | null>(null);
  const rag = useRagAvailable(workspaceId);
  const openAt = useCallback((id: string, remark: string) => setOpen({ id, remark }), []);
  const onAsk = useCallback((question: string, f: ConvFilters) => setAsk(askParams(question, f)), []);
  const closeAsk = useCallback(() => setAsk(null), []);
  // Another text in the field (or another filter) is a search again: the answer gives way to the list.
  const onFilters = useCallback((f: ConvFilters) => {
    setFilters(f);
    setAsk((a) => (a && (f.q.trim() !== a.question || f.room !== a.room || f.from !== a.from || f.to !== a.to || f.person !== a.person) ? null : a));
  }, []);
  useEffect(() => stopRemark, []); // the remark playing stops with the dialog
  const roomName = useRooms((s) => (filters.room ? (s.byId[filters.room]?.name ?? '') : ''));
  const close = (): void => {
    stopRemark();
    onClose();
  };
  return (
    <Modal open onClose={close} title={t('conv.title')} description={roomName || t('conv.allRooms')} wide fill initialFocus="body">
      <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="conversations">
        {open ? (
          <ConversationDetail
            key={open.id}
            workspaceId={workspaceId}
            conversationId={open.id}
            remarkId={open.remark}
            onBack={() => {
              stopRemark();
              setOpen(null);
            }}
          />
        ) : (
          <>
            <FilterBar workspaceId={workspaceId} filters={filters} onChange={onFilters} {...(rag ? { onAsk } : {})} />
            {rag && ask ? (
              <AskPanel workspaceId={workspaceId} ask={ask} onOpen={openAt} onClose={closeAsk} />
            ) : (
              <ConversationList workspaceId={workspaceId} filters={filters} onOpen={openAt} />
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

/** Text · «Спросить» (where RAG runs) · room · person · from · to. */
function FilterBar({
  workspaceId,
  filters,
  onChange,
  onAsk,
}: {
  workspaceId: string;
  filters: ConvFilters;
  onChange: (f: ConvFilters) => void;
  onAsk?: (question: string, f: ConvFilters) => void;
}): ReactNode {
  const [q, setQ] = useState(filters.q);
  // The text is debounced: search is one request per pause, not per key.
  useEffect(() => {
    const id = window.setTimeout(() => {
      if (q !== filters.q) onChange({ ...filters, q });
    }, 300);
    return () => window.clearTimeout(id);
  }, [q, filters, onChange]);
  const rooms = useRooms(
    useShallow((s) =>
      Object.values(s.byId)
        .filter((r) => r.workspaceId === workspaceId && hasConversations(r, true))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((r) => r.id),
    ),
  );
  const people = useWorkspaces(
    useShallow((s) =>
      Object.values(s.byId[workspaceId]?.members ?? {})
        .filter((m) => m.user && !m.user.isBot)
        .map((m) => m.user?.id ?? ''),
    ),
  );
  const sortedPeople = useMemo(() => [...people].sort((a, b) => memberName(workspaceId, a).localeCompare(memberName(workspaceId, b))), [people, workspaceId]);
  const set = (patch: Partial<ConvFilters>): void => onChange({ ...filters, ...patch });
  const any = filters.q || filters.from || filters.to || filters.person;
  const question = q.trim();
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="conversations-filters">
      <div className="min-w-[200px] flex-[2_1_260px]">
        <Input
          icon={<Search className="size-3.5" aria-hidden />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (onAsk && question && e.key === 'Enter' && !e.nativeEvent.isComposing) onAsk(question, filters);
          }}
          placeholder={onAsk ? t('conv.searchOrAsk') : t('conv.search')}
          aria-label={t('conv.search')}
          data-testid="conversations-q"
        />
      </div>
      {onAsk ? (
        <Button size="md" variant="secondary" disabled={!question} onClick={() => onAsk(question, filters)} title={t('conv.askHint')} data-testid="conversations-ask-button">
          <Sparkles className="size-4" aria-hidden />
          {t('conv.ask')}
        </Button>
      ) : null}
      <Select value={filters.room} onChange={(e) => set({ room: e.target.value })} aria-label={t('conv.room')} className="min-w-0 flex-[1_1_140px]" data-testid="conversations-room">
        <option value="">{t('conv.allRooms')}</option>
        {rooms.map((id) => (
          <option key={id} value={id}>
            {useRooms.getState().byId[id]?.name ?? ''}
          </option>
        ))}
      </Select>
      <Select value={filters.person} onChange={(e) => set({ person: e.target.value })} aria-label={t('conv.person')} className="min-w-0 flex-[1_1_140px]" data-testid="conversations-person">
        <option value="">{t('conv.anyone')}</option>
        {sortedPeople.map((id) => (
          <option key={id} value={id}>
            {memberName(workspaceId, id)}
          </option>
        ))}
      </Select>
      {/* The period wraps as one piece («с … по …»). */}
      <span className="flex items-center gap-1.5 text-caption text-muted">
        <label className="flex items-center gap-1.5">
          {t('conv.from')}
          <DateField value={filters.from} max={filters.to} onChange={(v) => set({ from: v })} label={t('conv.fromLabel')} testId="conversations-from" />
        </label>
        <label className="flex items-center gap-1.5">
          {t('conv.to')}
          <DateField value={filters.to} min={filters.from} onChange={(v) => set({ to: v })} label={t('conv.toLabel')} testId="conversations-to" />
        </label>
      </span>
      {any ? (
        <Button
          size="md"
          variant="secondary"
          onClick={() => {
            setQ('');
            onChange({ ...NO_CONV_FILTERS, room: filters.room });
          }}
        >
          {t('conv.reset')}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A date of the period: a text field with «любая дата» until focused or set — an empty native date
 * field shows today's date on iOS (it would read as a filter), and the placeholder says «any».
 */
function DateField({ value, min, max, onChange, label, testId }: { value: string; min?: string; max?: string; onChange: (v: string) => void; label: string; testId: string }): ReactNode {
  const [focused, setFocused] = useState(false);
  return (
    <Input
      type={value || focused ? 'date' : 'text'}
      value={value}
      placeholder={t('conv.anyDate')}
      {...(min ? { min } : {})}
      {...(max ? { max } : {})}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(e) => onChange(e.target.value)}
      aria-label={label}
      className="w-[132px]"
      data-testid={testId}
    />
  );
}

const PAGE = 30;
const LIST = { height: 'min(62vh, 520px)' };

/** The list: the room's own endpoint without text, search otherwise; pages load as it scrolls. */
function ConversationList({
  workspaceId,
  filters,
  onOpen,
}: {
  workspaceId: string;
  filters: ConvFilters;
  onOpen: (id: string, remark: string) => void;
}): ReactNode {
  const search = usesSearch(filters);
  const params = filterParams(filters);
  const q = filters.q.trim();
  const list = useInfiniteQuery({
    queryKey: search ? [...conversationSearchKey(workspaceId), filters.room, q, params] : [...conversationsKey(filters.room), params],
    initialPageParam: '',
    queryFn: async ({ pageParam, signal }): Promise<{ rows: ConvRow[]; next: string }> => {
      if (!search) {
        const r = await api.conversations.list(filters.room, { ...params, limit: PAGE, ...(pageParam ? { before: pageParam } : {}) }, signal);
        return { rows: r.conversations.map(rowOfConversation), next: r.nextBefore };
      }
      const p: Record<string, string> = { scope: workspaceId, type: 'conversations', limit: '20', ...params };
      if (q) p['q'] = q;
      if (filters.room) p['room'] = filters.room;
      if (pageParam) p['cursor'] = pageParam;
      const r = await api.search(p, signal);
      const items = r.sections[0]?.items ?? [];
      return { rows: items.flatMap((h) => rowOfHit(h) ?? []), next: r.sections[0]?.nextCursor ?? '' };
    },
    getNextPageParam: (last) => last.next || undefined,
  });
  const items = useMemo<ListItem[]>(() => withDays(list.data?.pages.flatMap((p) => p.rows) ?? []), [list.data]);
  const more = useCallback(() => {
    if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
  }, [list]);
  const filtered = !!(q || filters.from || filters.to || filters.person);

  if (list.isPending) {
    return (
      <div className="grid min-h-40 flex-1 place-items-center" data-testid="conversations-loading">
        <Spinner />
      </div>
    );
  }
  if (list.isError) {
    return (
      <div className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 text-body text-muted">
        {t('conv.failed')}
        <Button size="sm" variant="secondary" onClick={() => void list.refetch()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div className="flex min-h-40 flex-1 flex-col items-center justify-center gap-1 px-6 text-center" data-testid="conversations-empty">
        <span className="text-body text-fg">{filtered ? t('conv.nothing') : t('conv.empty')}</span>
        {filtered ? null : <span className="max-w-[420px] text-caption text-muted">{t('conv.emptyHint')}</span>}
      </div>
    );
  }
  return (
    <Virtuoso
      style={LIST}
      data={items}
      endReached={more}
      computeItemKey={(_i, it) => it.key}
      itemContent={(_i, it) =>
        it.kind === 'day' ? (
          <div className="px-2 pb-1 pt-3 text-caption font-semibold text-muted">{fmt.dayLabel(it.day)}</div>
        ) : (
          <Row row={it.row} workspaceId={workspaceId} showRoom={!filters.room} onOpen={onOpen} />
        )
      }
      components={{
        Footer: () =>
          list.isFetchingNextPage ? (
            <div className="grid h-10 place-items-center">
              <Spinner className="size-4" />
            </div>
          ) : null,
      }}
    />
  );
}

const Row = memo(function Row({ row, workspaceId, showRoom, onOpen }: { row: ConvRow; workspaceId: string; showRoom: boolean; onOpen: (id: string, remark: string) => void }): ReactNode {
  const room = useRooms((s) => (showRoom ? (s.byId[row.roomId]?.name ?? '') : ''));
  const author = useMemberName(workspaceId, row.authorId);
  return (
    <button
      type="button"
      onClick={() => onOpen(row.conversationId, row.remarkId)}
      className="flex w-full flex-col gap-1 rounded-[var(--radius-row)] px-2 py-2 text-left hover:bg-hover focus-visible:bg-hover"
      data-testid="conversation-row"
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-body font-semibold tabular-nums text-fg">{timeLine(row.at, row.endedAt, row.speechMs)}</span>
        {room ? <span className="min-w-0 truncate text-caption text-muted">· {room}</span> : null}
        <span className="min-w-0 flex-1" />
        <StatusChip status={row.status} access={row.access} />
        <People ids={row.people} workspaceId={workspaceId} />
      </span>
      {row.text ? (
        <span className={cx('line-clamp-2 text-body', row.snippet ? 'text-fg' : 'text-muted')}>
          {row.snippet && row.authorId ? <span className="font-semibold">{author}: </span> : null}
          {row.snippet ? <Snippet text={row.text} /> : row.text}
        </span>
      ) : null}
    </button>
  );
});

/** Up to five avatars of the conversation's people, «+N» for the rest. */
const People = memo(function People({ ids, workspaceId }: { ids: readonly string[]; workspaceId: string }): ReactNode {
  if (ids.length === 0) return null;
  const shown = ids.slice(0, 5);
  return (
    <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
      {shown.map((id) => (
        <Person key={id} id={id} workspaceId={workspaceId} />
      ))}
      {ids.length > shown.length ? <span className="pl-2.5 text-caption tabular-nums text-muted">+{ids.length - shown.length}</span> : null}
    </span>
  );
});

function Person({ id, workspaceId }: { id: string; workspaceId: string }): ReactNode {
  const name = useMemberName(workspaceId, id);
  const fileId = useWorkspaces((s) => s.byId[workspaceId]?.members[id]?.user?.avatarFileId || s.users[id]?.avatarFileId || '');
  return <Avatar userId={id} name={name} size={20} className="rounded-full ring-2 ring-elev" {...(fileId ? { fileId } : {})} />;
}
