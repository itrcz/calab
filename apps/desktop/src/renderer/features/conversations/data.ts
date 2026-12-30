import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { ConversationAccess, ConversationStatus, RoomType, type Conversation, type Room, type SearchHit } from '@calaba/protocol';
import { isTempRoom } from '../../lib/tempRooms';
import { useWorkspaces } from '../../stores/workspaces';

/** WorkspaceSnapshot.rag_available: «Спросить» in «Переговоры» (ADR-0186 §6). */
export const useRagAvailable = (workspaceId: string): boolean => useWorkspaces((s) => !!s.byId[workspaceId]?.ragAvailable);

/**
 * The «Переговоры» section (ADR-0181 §5.6, stage 3c): the data side — query keys, the rows the
 * list shows (a room's conversations and search hits in one shape), filters → request
 * parameters (ROOM_CONVERSATION: events.ts). What the caller may read is decided by the server (one
 * visibility rule); the client only hides the section where recording cannot run.
 */

export const conversationsKey = (roomId: string): readonly unknown[] => ['conversations', roomId];
export const conversationSearchKey = (workspaceId: string): readonly unknown[] => ['conversations-search', workspaceId];
export const conversationKey = (id: string): readonly unknown[] => ['conversation', id];
/** An answer of POST /api/conversations/ask (ADR-0186): kept while the dialog lives, never refetched. */
export const conversationAskKey = (workspaceId: string, ask: AskParams): readonly unknown[] => ['conversations-ask', workspaceId, ask.question, ask.room, ask.from, ask.to, ask.person];

/** A permanent voice room of a workspace where continuous recording can run: it has «Переговоры». */
export function hasConversations(room: Pick<Room, 'type' | 'expiresAt' | 'workspaceId'> | undefined, crrAvailable: boolean): boolean {
  return !!room && crrAvailable && !!room.workspaceId && room.type === RoomType.VOICE && !isTempRoom(room);
}

/** WorkspaceSnapshot.crr_available of a workspace (false until known). */
export const useCrrAvailable = (workspaceId: string | null | undefined): boolean => useWorkspaces((s) => (workspaceId ? !!s.byId[workspaceId]?.crrAvailable : false));

/** What I may do with one remark (ADR-0200 §7). The server checks the same; this only hides the UI. */
export interface RemarkRights {
  guest: boolean;
  /** I am the remark's author. */
  mine: boolean;
  /** MANAGE_RECORDINGS in the room (computePermissions). */
  manage: boolean;
  /** I am the workspace owner. */
  owner: boolean;
  /** The room is private and «Владелец видит приватное» is off: the owner neither opens nor brings back there (403 / 404 of the server). */
  closedRoom: boolean;
}

export function remarkActions(r: RemarkRights, hidden: boolean): { hide: boolean; unhide: boolean; reveal: boolean } {
  const may = !r.guest && (r.mine || r.manage);
  const asOwner = !r.guest && r.owner && !r.closedRoom;
  return {
    hide: !hidden && may,
    unhide: hidden && (may || asOwner),
    reveal: hidden && asOwner,
  };
}

/** One row of the list: a conversation of the room, or a search hit (a remark, or a conversation without q). */
export interface ConvRow {
  /** Row key: the remark for a remark hit, else the conversation. */
  key: string;
  conversationId: string;
  /** The matched remark (search with text); '' otherwise. */
  remarkId: string;
  roomId: string;
  at: Date;
  /** End of the conversation (room list, closed ones only; PARTIAL: of the last remark heard, always). */
  endedAt: Date | null;
  speechMs: number;
  status: ConversationStatus;
  access: ConversationAccess;
  people: readonly string[];
  /** The summary (room list, FULL) or the search snippet (U+0002 … U+0003 marks). */
  text: string;
  /** `text` is a search snippet with marks. */
  snippet: boolean;
  /** Author of the matched remark ('' = none / unknown). */
  authorId: string;
}

const ts = (t: Timestamp | undefined): Date | null => (t ? timestampDate(t) : null);

export function rowOfConversation(c: Conversation): ConvRow {
  return {
    key: c.id,
    conversationId: c.id,
    remarkId: '',
    roomId: c.roomId,
    at: ts(c.startedAt) ?? new Date(0),
    endedAt: ts(c.endedAt),
    speechMs: Number(c.speechMs),
    status: c.status,
    access: c.access,
    people: c.participantIds,
    text: c.access === ConversationAccess.FULL ? c.summary : '',
    snippet: false,
    authorId: '',
  };
}

export function rowOfHit(h: SearchHit): ConvRow | null {
  if (h.ref.case !== 'conversation') return null;
  const r = h.ref.value;
  return {
    key: r.remarkId || r.conversationId,
    conversationId: r.conversationId,
    remarkId: r.remarkId,
    roomId: r.roomId,
    at: ts(h.at) ?? new Date(0),
    endedAt: null,
    speechMs: Number(r.speechMs),
    status: ConversationStatus.UNSPECIFIED,
    access: ConversationAccess.UNSPECIFIED,
    people: [],
    text: h.snippet,
    snippet: r.remarkId !== '',
    authorId: h.authorId,
  };
}

/** A day header or a row of the virtualised list. */
export type ListItem = { kind: 'day'; key: string; day: Date } | { kind: 'row'; key: string; row: ConvRow };

const dayKey = (d: Date): string => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** Rows (newest first) with a day header before each local day. */
export function withDays(rows: readonly ConvRow[]): ListItem[] {
  const out: ListItem[] = [];
  let last = '';
  for (const row of rows) {
    const k = dayKey(row.at);
    if (k !== last) {
      out.push({ kind: 'day', key: `d:${k}`, day: new Date(row.at.getFullYear(), row.at.getMonth(), row.at.getDate()) });
      last = k;
    }
    out.push({ kind: 'row', key: `r:${row.key}`, row });
  }
  return out;
}

/** The list's filters. `from` / `to`: local dates `YYYY-MM-DD` ('' = open), `to` included. */
export interface ConvFilters {
  /** Room id; '' = every room of the workspace. */
  room: string;
  q: string;
  from: string;
  to: string;
  /** A person (author or present); '' = anyone. */
  person: string;
}

export const NO_CONV_FILTERS: ConvFilters = { room: '', q: '', from: '', to: '', person: '' };

function localDay(key: string, plusDays = 0): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plusDays) : null;
}

/** The filters as query parameters (from / to as RFC 3339 instants of the local days; `to` included). */
export function filterParams(f: ConvFilters): { from?: string; to?: string; people?: string } {
  const out: { from?: string; to?: string; people?: string } = {};
  const from = localDay(f.from);
  const to = localDay(f.to, 1);
  if (from) out.from = from.toISOString();
  if (to) out.to = to.toISOString();
  if (f.person) out.people = f.person;
  return out;
}

/** The room's own list answers (no text, one room); search answers the rest (text, every room). */
export const usesSearch = (f: ConvFilters): boolean => f.q.trim() !== '' || f.room === '';

/** «12 мин», «1 ч 05 мин», «40 с» — speech or a span. */
export function spanLabel(ms: number, units: { h: string; m: string; s: string }): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} ${units.s}`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} ${units.m}`;
  return `${Math.floor(min / 60)} ${units.h} ${String(min % 60).padStart(2, '0')} ${units.m}`;
}

/** A question asked in «Переговоры» with the filters of the moment (ADR-0186 §6). */
export interface AskParams {
  question: string;
  room: string;
  from: string;
  to: string;
  person: string;
}

export const askParams = (question: string, f: ConvFilters): AskParams => ({ question: question.trim(), room: f.room, from: f.from, to: f.to, person: f.person });

/** A piece of an answer: text, or a citation mark [n] of a remark the server let through. */
export type AnswerPart = { kind: 'text'; text: string } | { kind: 'cite'; n: number };

/** The answer's text cut at its marks [n]; a mark the citations do not have stays text. */
export function answerParts(text: string, cited: ReadonlySet<number>): AnswerPart[] {
  const out: AnswerPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (!cited.has(n)) continue;
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    out.push({ kind: 'cite', n });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}
