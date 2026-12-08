import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { useQuery } from '@tanstack/react-query';
import { AskConversationsResult, type AskConversationsResponse, type ConversationSearchHit } from '@calaba/protocol';
import { Sparkles, X } from 'lucide-react';
import { memo, useMemo, type ReactNode } from 'react';
import { Button, IconButton, Spinner, cx } from '../../components/ui';
import { t } from '../../i18n';
import { ApiError } from '../../lib/api/client';
import { api } from '../../lib/api/endpoints';
import { fmt } from '../../lib/format';
import { useRooms } from '../../stores/rooms';
import { answerParts, conversationAskKey, filterParams, type AskParams } from './data';

/** Sources listed under the answer (the context had up to 12 chunks). */
const SOURCES = 5;

/**
 * «Спросить» in «Переговоры» (ADR-0186 §6, docs/08 «Переговоры»): the answer of the workspace's
 * AI over the conversations the caller may read, with citation chips [n] — a chip opens the
 * conversation on that remark — and the sources found. Without an answer (no AI, the daily cap, a
 * failed call, nothing supported) the sources still show. One request per question (cached for the
 * dialog's life, never refetched); nothing polls or animates but the loader.
 */
export const AskPanel = memo(function AskPanel({
  workspaceId,
  ask,
  onOpen,
  onClose,
}: {
  workspaceId: string;
  ask: AskParams;
  onOpen: (conversationId: string, remarkId: string) => void;
  onClose: () => void;
}): ReactNode {
  const q = useQuery({
    queryKey: conversationAskKey(workspaceId, ask),
    queryFn: ({ signal }) => {
      const p = filterParams({ ...ask, q: '' });
      return api.conversations.ask(
        {
          question: ask.question,
          workspaceId,
          roomId: ask.room,
          people: ask.person ? [ask.person] : [],
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(p.from ? { from: timestampFromDate(new Date(p.from)) } : {}),
          ...(p.to ? { to: timestampFromDate(new Date(p.to)) } : {}),
        },
        signal,
      );
    },
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return (
    <section className="flex max-h-[min(62vh,520px)] flex-col gap-2 overflow-y-auto rounded-[var(--radius-card)] bg-hover/60 px-3 py-2" aria-live="polite" data-testid="conversations-ask">
      <div className="flex items-center gap-1.5">
        <Sparkles className="size-3.5 shrink-0 text-accent-text" aria-hidden />
        <h4 className="min-w-0 flex-1 truncate text-caption font-semibold text-muted" title={ask.question}>
          {ask.question}
        </h4>
        <IconButton size="sm" label={t('conv.askClose')} onClick={onClose} data-testid="conversations-ask-close">
          <X className="size-3.5" />
        </IconButton>
      </div>
      {q.isPending ? (
        <div className="flex items-center gap-2 py-1 text-body text-muted" data-testid="conversations-ask-loading">
          <Spinner className="size-4" />
          {t('conv.askLoading')}
        </div>
      ) : q.isError ? (
        <div className="flex flex-wrap items-center gap-2 py-1 text-body text-muted" data-testid="conversations-ask-error">
          {q.error instanceof ApiError && (q.error.status === 429 || q.error.code === 'ERROR_CODE_RATE_LIMITED') ? t('conv.askRate') : t('conv.askError')}
          <Button size="sm" variant="secondary" onClick={() => void q.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : (
        <Answer res={q.data} onOpen={onOpen} onRetry={() => void q.refetch()} />
      )}
    </section>
  );
});

/** The answer (or why there is none) and the sources. */
function Answer({ res, onOpen, onRetry }: { res: AskConversationsResponse; onOpen: (conversationId: string, remarkId: string) => void; onRetry: () => void }): ReactNode {
  const ok = res.result === AskConversationsResult.OK;
  const note = noteOf(res);
  return (
    <>
      {ok ? (
        <>
          <AnswerText res={res} onOpen={onOpen} />
          <p className="text-caption text-muted">{t('conv.askCaution')}</p>
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-body text-fg" data-testid="conversations-ask-note">
          {note}
          {res.result === AskConversationsResult.FAILED ? (
            <Button size="sm" variant="secondary" onClick={onRetry}>
              {t('common.retry')}
            </Button>
          ) : null}
        </div>
      )}
      {res.hits.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <h5 className="pt-1 text-caption font-semibold text-muted">{t('conv.askSources')}</h5>
          {res.hits.slice(0, SOURCES).map((h, i) => (
            <Source key={`${h.conversation?.id ?? ''}:${h.remarks[0]?.id ?? i}`} hit={h} onOpen={onOpen} />
          ))}
        </div>
      ) : null}
    </>
  );
}

function noteOf(res: AskConversationsResponse): string {
  switch (res.result) {
    case AskConversationsResult.NO_AI:
      return t('conv.askNoAi');
    case AskConversationsResult.LIMITED:
      return t('conv.askLimited');
    case AskConversationsResult.FAILED:
      return t('conv.askFailed');
    default:
      return res.hits.length > 0 ? t('conv.askNoSupport') : t('conv.askNothing');
  }
}

/** The model's text with the marks [n] as chips. */
function AnswerText({ res, onOpen }: { res: AskConversationsResponse; onOpen: (conversationId: string, remarkId: string) => void }): ReactNode {
  const byN = useMemo(() => new Map(res.citations.map((c) => [c.n, c])), [res.citations]);
  const parts = useMemo(() => answerParts(res.answer, new Set(byN.keys())), [res.answer, byN]);
  return (
    <p className="selectable whitespace-pre-wrap text-body text-fg" data-testid="conversations-ask-answer">
      {parts.map((p, i) => {
        if (p.kind === 'text') return <span key={i}>{p.text}</span>;
        const c = byN.get(p.n);
        const at = c?.at ? fmt.dateTime(timestampDate(c.at), 'short') : '';
        return (
          <button
            key={i}
            type="button"
            onClick={() => c && onOpen(c.conversationId, c.remarkId)}
            title={t('conv.askCite', { n: p.n, at })}
            aria-label={t('conv.askCite', { n: p.n, at })}
            className="mx-0.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent/15 px-1 align-[1px] text-[11px] font-semibold tabular-nums text-accent-text hover:bg-accent/25 focus-visible:bg-accent/25"
            data-inline-target
            data-testid="conversations-ask-cite"
          >
            {p.n}
          </button>
        );
      })}
    </p>
  );
}

/** A source: when, the room, the first remark; opens the conversation on it. */
function Source({ hit, onOpen }: { hit: ConversationSearchHit; onOpen: (conversationId: string, remarkId: string) => void }): ReactNode {
  const c = hit.conversation;
  const r = hit.remarks[0];
  const room = useRooms((s) => (c ? (s.byId[c.roomId]?.name ?? '') : ''));
  if (!c || !r) return null;
  const at = r.startedAt ? fmt.dateTime(timestampDate(r.startedAt), 'short') : '';
  return (
    <button
      type="button"
      onClick={() => onOpen(c.id, r.id)}
      className={cx('flex w-full min-w-0 flex-col rounded-[var(--radius-row)] px-1.5 py-1 text-left hover:bg-hover focus-visible:bg-hover')}
      data-testid="conversations-ask-source"
    >
      <span className="truncate text-caption tabular-nums text-muted">
        {at}
        {room ? ` · ${room}` : ''}
      </span>
      <span className="line-clamp-2 text-body text-fg">
        <span className="font-semibold">{r.name}: </span>
        {r.text}
      </span>
    </button>
  );
}
