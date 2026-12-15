import { normTaskKey, taskLinkKey } from './taskKeys';

/**
 * What the breadcrumb's key field (CBF-313) was given: a task key («cbf-312» → CBF-312), a pasted
 * task link of ours (`https://<origin>/t/CBF-312`), a queue's key prefix without a number
 * («dev» → DEV), or nothing usable. Pure.
 */
export type KeyJump = { kind: 'task'; key: string } | { kind: 'queue'; prefix: string } | null;

const PREFIX_RE = /^[A-Z][A-Z0-9]{1,5}$/;

export function parseKeyJump(input: string, origins: readonly string[] = []): KeyJump {
  const raw = input.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    const key = taskLinkKey(raw, origins);
    return key ? { kind: 'task', key } : null;
  }
  const s = raw.toUpperCase();
  const key = normTaskKey(s);
  if (key) return { kind: 'task', key };
  return PREFIX_RE.test(s) ? { kind: 'queue', prefix: s } : null;
}
