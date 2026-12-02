import { describe, expect, it, vi } from 'vitest';

vi.mock('../../platform', () => ({ platform: { kind: 'web', apiBase: '', apiFetch: vi.fn() } }));

const { ApiError } = await import('../../lib/api/client');
const { describeError } = await import('../../lib/api/errors');
const { t } = await import('../../i18n');
const m = await import('./model');

describe('two-factor code normalisation', () => {
  it('keeps the digits of a typed or pasted TOTP code, at most six', () => {
    expect(m.normalizeTotp('123 456')).toBe('123456');
    expect(m.normalizeTotp(' 12-34 56 ')).toBe('123456');
    expect(m.normalizeTotp('1234567')).toBe('123456');
    expect(m.normalizeTotp('12a3')).toBe('123');
    expect(m.normalizeTotp('')).toBe('');
  });

  it('groups a recovery code by four, upper case, whatever was pasted', () => {
    expect(m.normalizeRecovery('abcd efgh-ijkl mnop')).toBe('ABCD-EFGH-IJKL-MNOP');
    expect(m.normalizeRecovery('abcdefgh')).toBe('ABCD-EFGH');
    expect(m.normalizeRecovery('ABCD-EFGH-IJKL-MNOP-QRST')).toBe('ABCD-EFGH-IJKL-MNOP');
    expect(m.normalizeRecovery('ab')).toBe('AB');
    expect(m.recoveryComplete('ABCD-EFGH-IJKL-MNOP')).toBe(true);
    expect(m.recoveryComplete('ABCD-EFGH-IJKL-MNO')).toBe(false);
  });

  it('shows the secret in groups of four', () => {
    expect(m.secretForDisplay('jbswy3dpehpk3pxpjbswy3dpehpk3pxp')).toBe('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
    expect(m.groups('ABCDEF')).toEqual(['ABCD', 'EF']);
  });

  it('writes the recovery file: header, account, date, one code a line', () => {
    const text = m.recoveryFileText(['AAAA-BBBB-CCCC-DDDD', 'EEEE-FFFF-GGGG-HHHH'], { email: 'anna@calab.test', date: '2 декабря 2026 г.' });
    const lines = text.split('\n');
    expect(lines[0]).toBe(t('tfa.codes.fileHeader'));
    expect(text).toContain('anna@calab.test');
    expect(lines).toContain('AAAA-BBBB-CCCC-DDDD');
    expect(lines).toContain('EEEE-FFFF-GGGG-HHHH');
  });
});

describe('setup wizard steps', () => {
  const setup = { secret: 'S', otpauthUri: 'otpauth://totp/Calab:a?secret=S' };

  it('walks app → scan → code → codes and finishes only once the codes are saved', () => {
    let s = m.WIZARD_START;
    s = m.wizardReducer(s, { type: 'next' });
    expect(s.step).toBe('app'); // no secret yet: «Далее» waits for POST …/setup
    s = m.wizardReducer(s, { type: 'setup', setup });
    expect(s.step).toBe('scan');
    s = m.wizardReducer(s, { type: 'next' });
    expect(s.step).toBe('code');
    s = m.wizardReducer(s, { type: 'confirmed', codes: ['A', 'B'] });
    expect(s.step).toBe('codes');
    expect(s.setup).toBeNull(); // the secret is dropped once the factor is on
    expect(m.wizardCanFinish(s)).toBe(false);
    s = m.wizardReducer(s, { type: 'saved', value: true });
    expect(m.wizardCanFinish(s)).toBe(true);
    expect(m.wizardStepNumber(s.step)).toBe(4);
  });

  it('goes back without asking for a new secret, never back from the codes', () => {
    let s = m.wizardReducer(m.WIZARD_START, { type: 'setup', setup });
    s = m.wizardReducer(s, { type: 'next' });
    s = m.wizardReducer(s, { type: 'back' });
    expect(s.step).toBe('scan');
    s = m.wizardReducer(s, { type: 'back' });
    expect(s).toMatchObject({ step: 'app', setup });
    s = m.wizardReducer(s, { type: 'next' });
    expect(s.step).toBe('scan');
    s = m.wizardReducer(m.wizardReducer(s, { type: 'next' }), { type: 'confirmed', codes: ['A'] });
    expect(m.wizardReducer(s, { type: 'back' }).step).toBe('codes');
  });

  it('starts over when the pending setup died', () => {
    let s = m.wizardReducer(m.WIZARD_START, { type: 'setup', setup });
    s = m.wizardReducer(s, { type: 'next' });
    expect(m.wizardReducer(s, { type: 'restart' })).toEqual(m.WIZARD_START);
  });

  it('ignores a confirmation outside the code step', () => {
    expect(m.wizardReducer(m.WIZARD_START, { type: 'confirmed', codes: ['A'] })).toBe(m.WIZARD_START);
    expect(m.wizardReducer(m.WIZARD_START, { type: 'saved', value: true })).toBe(m.WIZARD_START);
  });
});

describe('sign-in second step', () => {
  it('opens the code step on a challenge and returns to the password when it expired', () => {
    let s: ReturnType<typeof m.loginReducer> = { kind: 'password' };
    expect(m.twoFactorChallenge({ code: 'ERROR_CODE_TWO_FACTOR_REQUIRED', twoFactorChallenge: 'ch' })).toBe('ch');
    expect(m.twoFactorChallenge({ code: 'ERROR_CODE_TWO_FACTOR_REQUIRED' })).toBeNull();
    expect(m.twoFactorChallenge({ code: 'ERROR_CODE_INVALID_CREDENTIALS', twoFactorChallenge: 'ch' })).toBeNull();
    s = m.loginReducer(s, { type: 'challenge', challenge: 'ch' });
    expect(s).toEqual({ kind: 'code', challenge: 'ch', recovery: false });
    s = m.loginReducer(s, { type: 'toggleRecovery' });
    expect(s).toEqual({ kind: 'code', challenge: 'ch', recovery: true });
    expect(m.loginCodeOutcome({ code: 'ERROR_CODE_CODE_EXPIRED', status: 422 }, true)).toEqual({ expired: true });
    s = m.loginReducer(s, { type: 'expired' });
    expect(s).toEqual({ kind: 'password', notice: 'expired' });
    expect(m.loginReducer(s, { type: 'toggleRecovery' })).toBe(s);
  });

  it('«Назад» forgets the challenge', () => {
    const s = m.loginReducer({ kind: 'password' }, { type: 'challenge', challenge: 'ch' });
    expect(m.loginReducer(s, { type: 'back' })).toEqual({ kind: 'password' });
  });

  it('keeps the code step on a wrong code or the limit', () => {
    expect(m.loginCodeOutcome({ code: 'ERROR_CODE_CODE_INVALID', status: 422 }, false)).toEqual({ expired: false, text: t('tfa.err.code') });
    expect(m.loginCodeOutcome({ code: 'ERROR_CODE_CODE_INVALID', status: 422 }, true)).toEqual({ expired: false, text: t('tfa.err.recovery') });
    expect(m.loginCodeOutcome({ code: 'ERROR_CODE_RATE_LIMITED', status: 429 }, false)).toEqual({ expired: false, text: t('tfa.err.rate') });
  });
});

describe('two-factor errors', () => {
  it('maps the account routes', () => {
    expect(m.twoFactorError(new ApiError('ERROR_CODE_CODE_INVALID', '', 422))).toEqual({ text: t('tfa.err.code'), field: 'code' });
    expect(m.twoFactorError(new ApiError('ERROR_CODE_CODE_INVALID', '', 422), true).text).toBe(t('tfa.err.recovery'));
    expect(m.twoFactorError(new ApiError('ERROR_CODE_INVALID_CREDENTIALS', '', 403))).toEqual({ text: t('tfa.err.password'), field: 'password' });
    expect(m.twoFactorError(new ApiError('ERROR_CODE_RATE_LIMITED', '', 429)).text).toBe(t('tfa.err.rate'));
    expect(m.twoFactorError(new ApiError('ERROR_CODE_CONFLICT', '', 409, undefined, { reason: 'TWO_FACTOR_NOT_PENDING' }))).toEqual({ text: t('tfa.err.notPending'), restart: true });
    expect(m.twoFactorError(new ApiError('ERROR_CODE_CONFLICT', '', 409, undefined, { reason: 'TWO_FACTOR_REQUIRED_BY_WORKSPACE' })).text).toBe(t('tfa.err.requiredByWorkspace'));
  });

  it('has its texts in the shared map', () => {
    expect(describeError(new ApiError('ERROR_CODE_TWO_FACTOR_SETUP_REQUIRED', '', 403)).text).toBe(t('tfa.err.setupRequired'));
    expect(describeError(new ApiError('ERROR_CODE_CONFLICT', '', 409, undefined, { reason: 'TWO_FACTOR_NOT_ENABLED' })).text).toBe(t('tfa.err.notEnabled'));
    expect(describeError(new ApiError('ERROR_CODE_CONFLICT', '', 409, undefined, { reason: 'TWO_FACTOR_ALREADY_ENABLED' })).text).toBe(t('tfa.err.alreadyEnabled'));
  });
});

describe('«Отключить» gating', () => {
  const names: Record<string, string> = { a: 'Команда Calab', b: 'Дизайн' };
  const nameOf = (id: string): string | undefined => names[id];

  it('is free without a workspace that requires the factor', () => {
    expect(m.disableBlock([], nameOf)).toBeNull();
  });

  it('names the workspaces that require it', () => {
    expect(m.disableBlock(['a'], nameOf)).toBe(t('tfa.settings.requiredBy', { names: 'Команда Calab' }));
    expect(m.disableBlock(['a', 'b'], nameOf)).toBe(t('tfa.settings.requiredByMany', { names: 'Команда Calab, Дизайн' }));
    expect(m.disableBlock(['a', 'gone'], nameOf)).toBe(t('tfa.settings.requiredBy', { names: 'Команда Calab' }));
  });

  it('still blocks when the workspace is not known here', () => {
    expect(m.disableBlock(['gone'], nameOf)).toBe(t('tfa.settings.requiredByUnknown'));
  });
});
