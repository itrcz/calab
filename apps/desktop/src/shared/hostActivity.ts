import { parseCallsOperation, type HostCallsOperation } from './hostCalls';
import { parseCalendarWidgetOperation, type CalendarWidgetOperation } from './hostCalendarWidget';
import { parseMediaPermissionsOperation, type MediaPermissionsOperation } from './hostPermissions';
import { parseRoomAudioOperation, type HostRoomAudioOperation } from './hostRoomAudio';
/** Local, optional host capability (ADR-0056), not a server/auth protocol. No product identifiers. */
export interface SessionActivitySnapshot {
  generation: number;
  status: 'connected' | 'reconnecting' | 'ended';
  muted: boolean;
  language: 'ru' | 'en';
}

export interface SessionActivityCapability {
  publish(snapshot: SessionActivitySnapshot): void;
  clear: (reason?: 'logout') => void;
}

/**
 * The voice session the shared web client is in, for the Android host's foreground service
 * (board #141): a room, a call (one-to-one or phone) or none. No room, call or session identifiers.
 */
export type HostMediaSession = 'room' | 'call' | 'none';

/** Android host only (`mediaSessionVersion`): keeps the microphone while the app is in the background. */
export interface HostMediaSessionCapability {
  /** The current voice session; `none` stops the host's foreground service. Sent on change only. */
  set(session: HostMediaSession, language: 'ru' | 'en'): void;
  /** «Выйти» / «Завершить» on the host's ongoing notification. */
  onLeave(listener: () => void): () => void;
}

export type HostActivityMessage =
  | ({ v: 1; type: 'calendarWidget'; host: number; document: string; seq: number; request: number } & CalendarWidgetOperation)
  | ({ v: 1; type: 'permissions'; host: number; document: string; seq: number; request: number } & MediaPermissionsOperation)
  | ({ v:1; type:'calls'; host:number; document:string; seq:number; request:number } & HostCallsOperation)
  | ({ v: 1; type: 'roomAudio'; host: number; document: string; seq: number; request: number } & HostRoomAudioOperation)
  | { v: 1; type: 'hello'; host: number; document: string }
  | { v: 1; type: 'revoke'; host: number; document: string; seq: number; reason?: 'logout' }
  | { v: 1; type: 'notifications'; host: number; document: string; seq: number; request: number; operation: 'status' | 'request' | 'clear' | 'ack' | 'test' | 'badge'; eventId?: string; body?: string; count?: number }
  | { v: 1; type: 'activity'; host: number; document: string; seq: number; snapshot: SessionActivitySnapshot }
  | { v: 1; type: 'media'; host: number; document: string; seq: number; session: HostMediaSession; language: 'ru' | 'en' };

export const HOST_ACTIVITY_MAX_LENGTH = 8192;
export const HOST_ACTIVITY_HEARTBEAT_MS = 30_000;
export const HOST_ACTIVITY_LEASE_SECONDS = 90;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseHostActivityMessage(raw: string): HostActivityMessage | null {
  if (raw.length > HOST_ACTIVITY_MAX_LENGTH) return null;
  // Also runs inside the native JS host: do not require a browser encoding global.
  let bytes = 0;
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes > HOST_ACTIVITY_MAX_LENGTH) return null;
  }
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!record(value) || value.v !== 1 || !counter(value.host) || typeof value.document !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(value.document)) return null;
  const base = ['v', 'type', 'host', 'document'];
  if (value.type === 'hello' && keys(value, base)) return value as unknown as HostActivityMessage;
  if (!counter(value.seq) || value.seq < 1) return null;
  if (value.type === 'revoke' && (keys(value, [...base, 'seq']) || (value.reason === 'logout' && keys(value, [...base, 'seq', 'reason'])))) return value as unknown as HostActivityMessage;
  if (value.type === 'permissions' && counter(value.request) && value.request > 0) {
    const fields = Object.fromEntries(Object.entries(value).filter(([key]) => ![...base, 'seq', 'request'].includes(key)));
    return parseMediaPermissionsOperation(fields) ? value as unknown as HostActivityMessage : null;
  }
  if (value.type === 'calendarWidget' && counter(value.request) && value.request > 0) {
    const fields = Object.fromEntries(Object.entries(value).filter(([key]) => ![...base, 'seq', 'request'].includes(key)));
    return parseCalendarWidgetOperation(fields) ? value as unknown as HostActivityMessage : null;
  }
  if (value.type === 'calls' && counter(value.request) && value.request > 0) {
    const fields = Object.fromEntries(Object.entries(value).filter(([key]) => ![...base, 'seq', 'request'].includes(key)));
    if (parseCallsOperation(fields)) return value as unknown as HostActivityMessage;
    return null;
  }
  if (value.type === 'roomAudio' && counter(value.request) && value.request > 0) {
    const fields = Object.fromEntries(Object.entries(value).filter(([key]) => ![...base, 'seq', 'request'].includes(key)));
    return parseRoomAudioOperation(fields) ? value as unknown as HostActivityMessage : null;
  }
  if (value.type === 'notifications' && value.operation === 'badge' && keys(value, [...base, 'seq', 'request', 'operation', 'count']) && counter(value.request) && value.request > 0 && counter(value.count) && value.count <= 99999) return value as unknown as HostActivityMessage;
  if (value.type === 'notifications' && value.operation === 'ack' && keys(value, [...base, 'seq', 'request', 'operation', 'eventId']) && counter(value.request) && value.request > 0 && typeof value.eventId === 'string' && /^[0-9a-f-]{36}$/i.test(value.eventId)) return value as unknown as HostActivityMessage;
  if (value.type === 'notifications' && value.operation === 'test' && keys(value, [...base, 'seq', 'request', 'operation', 'body']) && counter(value.request) && value.request > 0 && typeof value.body === 'string' && value.body.trim().length > 0 && value.body.length <= 512) return value as unknown as HostActivityMessage;
  if (value.type === 'notifications' && keys(value, [...base, 'seq', 'request', 'operation']) && counter(value.request) && value.request > 0 &&
      ['status', 'request', 'clear'].includes(String(value.operation))) return value as unknown as HostActivityMessage;
  if (value.type === 'media') return keys(value, [...base, 'seq', 'session', 'language']) && ['room', 'call', 'none'].includes(String(value.session)) &&
    (value.language === 'ru' || value.language === 'en') ? value as unknown as HostActivityMessage : null;
  if (value.type !== 'activity' || !keys(value, [...base, 'seq', 'snapshot']) || !record(value.snapshot)) return null;
  const s = value.snapshot;
  if (!keys(s, ['generation', 'status', 'muted', 'language']) || !counter(s.generation) ||
      !['connected', 'reconnecting', 'ended'].includes(String(s.status)) || typeof s.muted !== 'boolean' ||
      (s.language !== 'ru' && s.language !== 'en')) return null;
  return value as unknown as HostActivityMessage;
}

/**
 * Routes the phone host may hand to an already running page (ADR-0142): a task, a workspace
 * invite or a room link, and the in-app addresses of a board, a message, a wiki page, a canvas, a
 * meeting and a Disk item. Every id has the shape the web's own parsers use (services/links.ts):
 * a task slug is an actual task key (`parseBoardLink`, `[A-Za-z][A-Za-z0-9]{1,5}-[0-9]{1,7}`),
 * `join`/`r` keep the wider invite-code rule, the others take the 36-char uuid form — so a route
 * the web would ignore does not remount the WebView. Returns the canonical path (no trailing
 * slash; a message link keeps `?thread=<reply>`) or null. Runs in the native JS host too: no URL parsing.
 */
const TASK_KEY = /^[A-Za-z][A-Za-z0-9]{1,5}-[0-9]{1,7}$/;
const INVITE_CODE = /^[A-Za-z0-9_-]{4,64}$/;
const UUID = /^[0-9a-fA-F-]{36}$/;
/** Kinds whose single id is a uuid: board, wiki page, canvas, event, Disk item. */
const UUID_KINDS = new Set(['b', 'wiki', 'canvas', 'e', 'disk']);

export function hostLinkRoute(path: string): string | null {
  // A message; a thread reply's `?thread=<reply>` (ADR-0192 §3) is the one query a route keeps.
  const msg = /^\/m\/([^/?]+)\/([^/?]+)\/?(?:\?thread=([^&#/]+))?$/.exec(path);
  if (msg?.[1] && msg[2]) {
    if (!UUID.test(msg[1]) || !UUID.test(msg[2]) || (msg[3] !== undefined && !UUID.test(msg[3]))) return null;
    return `/m/${msg[1]}/${msg[2]}${msg[3] ? `?thread=${msg[3]}` : ''}`;
  }
  const m = /^\/(t|join|r|b|wiki|canvas|e|disk)\/([^/]+)\/?$/.exec(path);
  if (!m?.[1] || !m[2]) return null;
  const ok = m[1] === 't' ? TASK_KEY.test(m[2]) : UUID_KINDS.has(m[1]) ? UUID.test(m[2]) : INVITE_CODE.test(m[2]);
  return ok ? `/${m[1]}/${m[2]}` : null;
}

export type HostNotificationPermission = 'unsupported' | 'default' | 'denied' | 'granted';
export type HostNotificationTestResult = 'scheduled' | 'denied' | 'unsupported' | 'failed';
export function parseNotificationTestResult(value: unknown): HostNotificationTestResult | null {
 return value === 'scheduled' || value === 'denied' || value === 'unsupported' || value === 'failed' ? value : null;
}
export interface HostPushReference { binding: string; eventId: string; expiresAt: number }
/**
 * A notification tap. `action` (Android, ADR-0071) is the button of a call notification the user
 * pressed; absent for a plain tap and on iOS.
 */
export interface HostPushTap extends HostPushReference { action?: 'answer' | 'decline' }
export interface HostNotificationState {
 permission: HostNotificationPermission;
 appId?: string; environment?: 'development' | 'production'; installationId?: string; token?: string;
 /** The transport of `token`: absent is APNs (iOS); `fcm` is the Android host (ADR-0070, Android). */
 provider?: 'fcm';
 tap?: HostPushTap;
}
export interface HostNotificationsCapability {
 /** Absolute app-icon count; zero clears. iOS hosts advertising badge v1 only. */
 setBadge?: (count: number) => void;
 /** A local OS banner only; does not prove remote APNs delivery. Absent on older binaries. */
 test?: (body: string) => Promise<HostNotificationTestResult>;
 state: (requestPermission?: boolean) => Promise<HostNotificationState>;
 subscribe: (listener: (state: HostNotificationState) => void) => () => void;
 clear: (reason?: 'logout') => void;
 acknowledge: (reference: HostPushReference) => void;
}
export function parsePushReference(value: unknown): HostPushReference | null {
 if (!record(value) || !keys(value, ['binding', 'eventId', 'expiresAt']) ||
  typeof value.binding !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.binding) ||
  typeof value.eventId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.eventId) ||
  typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now()) return null;
 return value as unknown as HostPushReference;
}
function parsePushTap(value: unknown): HostPushTap | null {
 if (!record(value) || !Object.hasOwn(value, 'action')) return parsePushReference(value);
 if (value.action !== 'answer' && value.action !== 'decline') return null;
 const { action, ...reference } = value;
 return parsePushReference(reference) ? { ...(reference as unknown as HostPushReference), action } : null;
}
/** An FCM registration token: opaque URL-safe text with `:` (no fixed format; the server caps it at 4096). */
const FCM_TOKEN = /^[A-Za-z0-9_:.-]{32,4096}$/;
export function parseNotificationState(value: unknown): HostNotificationState | null {
 if (!record(value) || !['unsupported', 'default', 'denied', 'granted'].includes(String(value.permission)) ||
  Object.keys(value).some(k => !['permission','appId','environment','installationId','token','provider','tap'].includes(k))) return null;
 const fcm = value.provider === 'fcm';
 if (value.provider !== undefined && (!fcm || value.token === undefined || value.environment !== 'production')) return null;
 if (value.token !== undefined && (value.permission !== 'granted' || typeof value.token !== 'string' || !(fcm ? FCM_TOKEN : /^[0-9a-f]{32,512}$/i).test(value.token) ||
  typeof value.appId !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/.test(value.appId) || value.appId.length > 255 ||
  !['development','production'].includes(String(value.environment)) || typeof value.installationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.installationId))) return null;
 if (value.tap !== undefined && !parsePushTap(value.tap)) return null;
 return value as unknown as HostNotificationState;
}
