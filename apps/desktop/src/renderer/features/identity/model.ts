import { IdentityAccessReason, SessionAuthorityKind, type SessionAuthority, type WorkspaceIdentityAccess } from '@calaba/protocol';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { MessageKey } from '../../i18n';
export function localAuthority(authority: SessionAuthority | null): boolean {
  // Older local-only servers do not provide authority. Unknown explicit kinds remain restricted.
  return authority === null || authority.kind === SessionAuthorityKind.LOCAL_ACCOUNT;
}
export function accessLocked(access: WorkspaceIdentityAccess | undefined, now = Date.now()): boolean {
  return (
    !!access &&
    (access.reason !== IdentityAccessReason.ALLOWED || (!!access.validUntil && timestampDate(access.validUntil).getTime() <= now))
  );
}
/**
 * The server could not evaluate access (a database stall): not a decision (ADR-0166). Nothing
 * is dropped or locked for it — the workspace stays on screen as it was, its call goes on.
 */
export function accessUndecided(access: WorkspaceIdentityAccess | undefined): boolean {
  return access?.reason === IdentityAccessReason.DEPENDENCY_UNAVAILABLE;
}
/** Closed for unpaid billing (ADR-0080 §8): content is locked, the workspace stays as a stub with the paywall. */
export function billingLocked(access: WorkspaceIdentityAccess | undefined): boolean {
  return access?.reason === IdentityAccessReason.BILLING_SUSPENDED;
}
/** The lock screen («Пространство заблокировано», SSO step-up…): any lock except billing, which shows the paywall. */
export function lockScreen(access: WorkspaceIdentityAccess | undefined, now = Date.now()): boolean {
  return accessLocked(access, now) && !billingLocked(access);
}
/**
 * The two-factor variant of the lock (ADR-0178 §10): the workspace requires it, or the lock is
 * held open on the recovery codes after the factor was confirmed (`useIdentity.twoFactorHold`).
 */
export function twoFactorLock(access: WorkspaceIdentityAccess | undefined, held: boolean): boolean {
  return held || access?.reason === IdentityAccessReason.TWO_FACTOR_REQUIRED;
}
export function reasonKey(reason: IdentityAccessReason): MessageKey {
  switch (reason) {
    case IdentityAccessReason.TWO_FACTOR_REQUIRED:
      return 'tfa.err.setupRequired';
    case IdentityAccessReason.ALLOWED:
      return 'identity.enabled';
    case IdentityAccessReason.DIRECTORY_DENIED:
      return 'identity.directoryDenied';
    case IdentityAccessReason.ENTITLEMENT_REQUIRED:
      return 'identity.plan';
    case IdentityAccessReason.SCOPE_DENIED:
      return 'identity.scope';
    case IdentityAccessReason.RECOVERY_ONLY:
      return 'identity.recoveryOnly';
    case IdentityAccessReason.DEPENDENCY_UNAVAILABLE:
      return 'identity.checkUnavailable';
    default:
      return 'identity.required';
  }
}
/**
 * Title of a workspace the client holds closed. A dependency outage (the server could not
 * evaluate access, e.g. a DB timeout) is not a lock and must not read «workspace locked» (#115).
 */
export function lockTitleKey(reason: IdentityAccessReason | undefined): MessageKey {
  if (reason === IdentityAccessReason.BILLING_SUSPENDED) return 'billing.paywall.title';
  if (reason === IdentityAccessReason.TWO_FACTOR_REQUIRED) return 'tfa.lock.title';
  return reason === IdentityAccessReason.DEPENDENCY_UNAVAILABLE ? 'identity.lockedUnavailable' : 'identity.locked';
}
export function consentHandle(url: string): string | null {
  const parsed = new URL(url);
  if (parsed.pathname !== '/oauth/consent' || parsed.searchParams.getAll('request').length !== 1) return null;
  const handle = parsed.searchParams.get('request') ?? '';
  return /^[A-Za-z0-9_-]{32,128}$/.test(handle) ? handle : null;
}
export const lines = (value: string): string[] =>
  value
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
