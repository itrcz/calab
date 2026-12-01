import { plural, t } from '../i18n';
import { ApiError } from '../lib/api/client';
import { api } from '../lib/api/endpoints';
import { log } from '../lib/log';
import type { ForwardItem, ForwardResult } from '../features/chat/forwardModel';
import { createPacer } from '../features/chat/selectModel';
import { useMessages } from '../stores/messages';
import { toast } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { ensureDm } from './dms';

/** «Переслать…» (ADR-0033): opens the target picker for the message. */
export function openForward(roomId: string, messageId: string): void {
  useUi.getState().openDialog({ kind: 'forward', roomId, messageId });
}

/**
 * «Переслать» (ADR-0033): one POST …/forward per target, one after another (the server's send
 * rate limit counts each). A person's DM is opened first when needed (get-or-create). The
 * copies also arrive as MESSAGE_CREATE; the answer is applied at once for a loaded room.
 */
export async function forwardMessage(roomId: string, messageId: string, targets: readonly ForwardItem[]): Promise<ForwardResult> {
  const res: ForwardResult = { sent: 0, failed: [], refused: false };
  for (const target of targets) {
    try {
      const to = target.kind === 'room' ? target.roomId : await ensureDm(target.userId);
      const r = await api.messages.forward(roomId, messageId, to);
      if (r.message) useMessages.getState().upsert(r.message);
      res.sent++;
    } catch (e) {
      log.warn('forward failed', e);
      if (e instanceof ApiError && e.reason === 'NOT_FORWARDABLE') {
        // The message itself cannot go anywhere (a bot command): the other targets would fail too.
        res.refused = true;
        break;
      }
      res.failed.push(target.name);
    }
  }
  return res;
}

/** Several messages at once (CBF-199, selection mode): the picker opens for them, oldest first. */
export function openForwardMany(roomId: string, messageIds: readonly string[]): void {
  const [first] = messageIds;
  if (first === undefined) return;
  useUi.getState().openDialog({ kind: 'forward', roomId, messageId: first, messageIds });
}

export interface ForwardManyResult {
  /** Copies delivered / not delivered, over every target. */
  sent: number;
  failed: number;
  total: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * «Переслать N» (CBF-199): for each target its messages in the given (chronological) order, one
 * POST …/forward per message — no batch endpoint. Paced like the server's message limiter
 * (burst 5, then 1 per second); a 429 waits its Retry-After and tries once more. A message that
 * fails does not stop the rest; `onProgress` gets the number of requests done.
 */
export async function forwardMany(
  roomId: string,
  messageIds: readonly string[],
  targets: readonly ForwardItem[],
  onProgress?: (done: number, total: number) => void,
): Promise<ForwardManyResult> {
  const total = messageIds.length * targets.length;
  const res: ForwardManyResult = { sent: 0, failed: 0, total };
  const pace = createPacer();
  let done = 0;
  const step = (ok: boolean): void => {
    if (ok) res.sent++;
    else res.failed++;
    onProgress?.(++done, total);
  };
  for (const target of targets) {
    let to: string;
    try {
      to = target.kind === 'room' ? target.roomId : await ensureDm(target.userId);
    } catch (e) {
      log.warn('forward: target unavailable', e);
      for (let i = 0; i < messageIds.length; i++) step(false);
      continue;
    }
    for (const id of messageIds) {
      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        const wait = pace();
        if (wait > 0) await sleep(wait);
        try {
          const r = await api.messages.forward(roomId, id, to);
          if (r.message) useMessages.getState().upsert(r.message);
          ok = true;
        } catch (e) {
          log.warn('forward failed', e);
          if (!(e instanceof ApiError) || e.status !== 429) break;
          await sleep(Math.min(10, e.retryAfter ?? 1) * 1000);
        }
      }
      step(ok);
    }
  }
  return res;
}

/** The toasts after forwardMany: «Переслано: N», «Не удалось переслать: K из M». */
export function reportForwardMany(r: ForwardManyResult): void {
  if (r.sent > 0) toast.success(plural('chat.fwd.doneMany', r.sent));
  if (r.failed > 0) toast.error(t('chat.fwd.failedMany', { failed: r.failed, total: r.total }));
}

/** The toasts after a forward: «Переслано в N чатов», an error per failed target. */
export function reportForward(r: ForwardResult): void {
  if (r.refused) {
    toast.error(t('chat.fwd.notForwardable'));
    return;
  }
  if (r.sent > 0) toast.success(plural('chat.fwd.done', r.sent));
  for (const name of r.failed) toast.error(t('chat.fwd.failed', { name }));
}
