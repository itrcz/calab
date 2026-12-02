import { t } from '../../i18n';
import { ApiError } from '../../lib/api/client';
import { describeError } from '../../lib/api/errors';

/**
 * Pure logic of two-factor authentication on the client (ADR-0178 §10): code normalisation, the
 * setup wizard's steps, the sign-in second step, the error texts. No stores, no DOM: the secret,
 * the challenge and the recovery codes live only in the state of the component that shows them.
 */

export const TOTP_LENGTH = 6;
/** A recovery code without dashes: 16 Crockford base32 characters (ADR-0178 §2). */
export const RECOVERY_LENGTH = 16;

/** A TOTP code as typed or pasted: digits only (spaces, dashes, a «123 456» paste), at most 6. */
export function normalizeTotp(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, TOTP_LENGTH);
}

/**
 * A recovery code as typed or pasted: upper case, letters and digits only, shown in groups of four
 * (`XXXX-XXXX-XXXX-XXXX`). The server ignores dashes and case; the dashes here are only for the eye.
 */
export function normalizeRecovery(raw: string): string {
  const bare = raw
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, RECOVERY_LENGTH);
  return groups(bare).join('-');
}

export function recoveryComplete(value: string): boolean {
  return value.replace(/-/g, '').length === RECOVERY_LENGTH;
}

/** Groups of four for reading a key or a code aloud (the last group may be shorter). */
export function groups(value: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) out.push(value.slice(i, i + size));
  return out;
}

/** The base32 secret for manual entry: `ABCD EFGH …` (an authenticator ignores the spaces). */
export function secretForDisplay(secret: string): string {
  return groups(secret.replace(/\s/g, '').toUpperCase()).join(' ');
}

/** The `.txt` the user downloads in step 4: a header, the account, the date, one code a line. */
export function recoveryFileText(codes: readonly string[], account: { email: string; date: string }): string {
  return [
    t('tfa.codes.fileHeader'),
    t('tfa.codes.fileAccount', { email: account.email }),
    t('tfa.codes.fileDate', { date: account.date }),
    '',
    ...codes,
    '',
    t('tfa.codes.fileNote'),
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- the setup wizard

export type WizardStep = 'app' | 'scan' | 'code' | 'codes';
export const WIZARD_STEPS: readonly WizardStep[] = ['app', 'scan', 'code', 'codes'];

export interface WizardSetup {
  secret: string;
  otpauthUri: string;
}

export interface WizardState {
  step: WizardStep;
  /** POST /api/me/two-factor/setup answer; null until it came (and after the pending setup died). */
  setup: WizardSetup | null;
  codes: readonly string[];
  /** «Я сохранил коды»: enables «Готово». */
  saved: boolean;
}

export type WizardAction =
  | { type: 'setup'; setup: WizardSetup }
  | { type: 'next' }
  | { type: 'back' }
  | { type: 'confirmed'; codes: readonly string[] }
  | { type: 'saved'; value: boolean }
  /** 409 TWO_FACTOR_NOT_PENDING: the setup in progress is gone (replaced, expired) — start over. */
  | { type: 'restart' };

export const WIZARD_START: WizardState = { step: 'app', setup: null, codes: [], saved: false };

export function wizardReducer(s: WizardState, a: WizardAction): WizardState {
  switch (a.type) {
    case 'setup':
      // The secret came: straight to the QR code (step 1 «Далее» waits for it).
      return s.step === 'app' ? { ...s, setup: a.setup, step: 'scan' } : s;
    case 'next':
      if (s.step === 'app') return s.setup ? { ...s, step: 'scan' } : s;
      if (s.step === 'scan') return { ...s, step: 'code' };
      return s;
    case 'back':
      // No way back from the codes: the factor is on, they are shown once.
      if (s.step === 'scan') return { ...s, step: 'app' };
      if (s.step === 'code') return { ...s, step: 'scan' };
      return s;
    case 'confirmed':
      return s.step === 'code' ? { ...s, step: 'codes', codes: a.codes, saved: false, setup: null } : s;
    case 'saved':
      return s.step === 'codes' ? { ...s, saved: a.value } : s;
    case 'restart':
      return WIZARD_START;
  }
}

export function wizardStepNumber(step: WizardStep): number {
  return WIZARD_STEPS.indexOf(step) + 1;
}

export function wizardCanFinish(s: WizardState): boolean {
  return s.step === 'codes' && s.saved && s.codes.length > 0;
}

// ---------------------------------------------------------------- the sign-in second step

export type LoginStage =
  | { kind: 'password'; notice?: 'expired' }
  | { kind: 'code'; challenge: string; recovery: boolean };

export type LoginEvent =
  /** POST /api/auth/login answered 401 TWO_FACTOR_REQUIRED with a challenge. */
  | { type: 'challenge'; challenge: string }
  | { type: 'toggleRecovery' }
  /** POST /api/auth/login/two-factor answered 422 CODE_EXPIRED: the challenge is dead. */
  | { type: 'expired' }
  | { type: 'back' };

export function loginReducer(s: LoginStage, e: LoginEvent): LoginStage {
  switch (e.type) {
    case 'challenge':
      return e.challenge ? { kind: 'code', challenge: e.challenge, recovery: false } : s;
    case 'toggleRecovery':
      return s.kind === 'code' ? { ...s, recovery: !s.recovery } : s;
    case 'expired':
      return { kind: 'password', notice: 'expired' };
    case 'back':
      return { kind: 'password' };
  }
}

/** The challenge of a sign-in answer, when it asks for the second step. */
export function twoFactorChallenge(e: { code: string; twoFactorChallenge?: string }): string | null {
  return e.code === 'ERROR_CODE_TWO_FACTOR_REQUIRED' && e.twoFactorChallenge ? e.twoFactorChallenge : null;
}

/** What a failed second step does: stay with an error under the field, or back to the password. */
export function loginCodeOutcome(e: { code: string; status: number }, recovery: boolean): { expired: true } | { expired: false; text: string } {
  if (e.code === 'ERROR_CODE_CODE_EXPIRED') return { expired: true };
  if (e.code === 'ERROR_CODE_CODE_INVALID') return { expired: false, text: t(recovery ? 'tfa.err.recovery' : 'tfa.err.code') };
  if (e.code === 'ERROR_CODE_RATE_LIMITED' || e.status === 429) return { expired: false, text: t('tfa.err.rate') };
  if (e.code === 'ERROR_CODE_UNAVAILABLE' && e.status === 0) return { expired: false, text: t('auth.err.unreachable') };
  return { expired: false, text: describeError(new ApiError(e.code, '', e.status)).text };
}

// ---------------------------------------------------------------- errors of the account routes

export interface TwoFactorErrorText {
  text: string;
  /** The setup in progress is gone: the wizard starts over. */
  restart?: true;
  /** The error belongs to the password field (disable). */
  field?: 'password' | 'code';
}

/** An error of /api/me/two-factor/* → the text by the field; `recovery` = a recovery code was sent. */
export function twoFactorError(e: unknown, recovery = false): TwoFactorErrorText {
  if (e instanceof ApiError) {
    if (e.code === 'ERROR_CODE_CODE_INVALID') return { text: t(recovery ? 'tfa.err.recovery' : 'tfa.err.code'), field: 'code' };
    if (e.code === 'ERROR_CODE_RATE_LIMITED' || e.status === 429) return { text: t('tfa.err.rate') };
    if (e.code === 'ERROR_CODE_INVALID_CREDENTIALS') return { text: t('tfa.err.password'), field: 'password' };
    // The reasons (TWO_FACTOR_NOT_PENDING …) have their texts in the shared map (lib/api/errors.ts).
    if (e.reason === 'TWO_FACTOR_NOT_PENDING') return { text: describeError(e).text, restart: true };
  }
  return { text: describeError(e).text };
}

// ---------------------------------------------------------------- «Отключить»

/**
 * «Отключить» is refused while a workspace of the account requires the factor (409
 * TWO_FACTOR_REQUIRED_BY_WORKSPACE): the button is disabled with the names it knows of.
 */
export function disableBlock(requiredBy: readonly string[], nameOf: (id: string) => string | undefined): string | null {
  if (requiredBy.length === 0) return null;
  const names = requiredBy.map(nameOf).filter((n): n is string => !!n);
  if (names.length === 0) return t('tfa.settings.requiredByUnknown');
  return t(names.length === 1 ? 'tfa.settings.requiredBy' : 'tfa.settings.requiredByMany', { names: names.join(', ') });
}
