import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IDS, MOCK_RECOVERY_CODES, MOCK_TOTP_CODE, MOCK_TOTP_SECRET, PASSWORD, startMockServer, type MockServer } from './mock-server';

// Two-factor authentication of the mock API (ADR-0178), the routes the visual tests drive.

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer({ scenario: 'data' });
});
afterAll(async () => {
  await server.close();
});

const json = { 'Content-Type': 'application/json' };
const post = (path: string, body: unknown, token?: string): Promise<Response> =>
  fetch(`${server.url}${path}`, { method: 'POST', headers: { ...json, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const get = (path: string, token: string): Promise<Response> => fetch(`${server.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });

describe('mock two-factor', () => {
  it('sets up, signs in with a challenge and a recovery code once, counts the workspace', async () => {
    server.reset('data');
    const first = (await (await post('/api/auth/login', { email: 'owner@calaba.test', password: PASSWORD })).json()) as { tokens: { accessToken: string } };
    const token = first.tokens.accessToken;

    const setup = (await (await post('/api/me/two-factor/setup', {}, token)).json()) as { secret: string; otpauthUri: string };
    expect(setup.secret).toBe(MOCK_TOTP_SECRET);
    expect(setup.otpauthUri).toContain(`secret=${MOCK_TOTP_SECRET}`);
    const wrong = await post('/api/me/two-factor/confirm', { code: '000000' }, token);
    expect(wrong.status).toBe(422);
    const ok = (await (await post('/api/me/two-factor/confirm', { code: MOCK_TOTP_CODE }, token)).json()) as { recoveryCodes: string[]; status: { enabled: boolean } };
    expect(ok.recoveryCodes).toEqual([...MOCK_RECOVERY_CODES]);
    expect(ok.status.enabled).toBe(true);

    const denied = await post('/api/auth/login', { email: 'owner@calaba.test', password: PASSWORD });
    expect(denied.status).toBe(401);
    const err = (await denied.json()) as { code: string; twoFactorChallenge: string };
    expect(err.code).toBe('ERROR_CODE_TWO_FACTOR_REQUIRED');
    const code = (MOCK_RECOVERY_CODES[0] ?? '').toLowerCase().replace(/-/g, ' ');
    const signed = await post('/api/auth/login/two-factor', { challenge: err.twoFactorChallenge, code });
    expect(signed.status).toBe(200);
    // The challenge and the recovery code are single-use.
    expect((await post('/api/auth/login/two-factor', { challenge: err.twoFactorChallenge, code: MOCK_TOTP_CODE })).status).toBe(422);
    const again = (await (await post('/api/auth/login', { email: 'owner@calaba.test', password: PASSWORD })).json()) as { twoFactorChallenge: string };
    expect((await post('/api/auth/login/two-factor', { challenge: again.twoFactorChallenge, code })).status).toBe(422);

    const fresh = (await signed.json()) as { tokens: { accessToken: string } };
    const status = (await (await get('/api/me/two-factor', fresh.tokens.accessToken)).json()) as { recoveryCodesLeft: number };
    expect(status.recoveryCodesLeft).toBe(MOCK_RECOVERY_CODES.length - 1);
    const summary = (await (await get(`/api/workspaces/${IDS.workspaces.main}/two-factor/summary`, fresh.tokens.accessToken)).json()) as { membersTotal: number; membersWithout: number; userIdsWithout: string[] };
    expect(summary.membersWithout).toBe(summary.membersTotal - 1);
    expect(summary.userIdsWithout).not.toContain(IDS.users.anna);
  });

  it('refuses requireTwoFactor without the caller’s own factor in the session', async () => {
    server.reset('data');
    const first = (await (await post('/api/auth/login', { email: 'owner@calaba.test', password: PASSWORD })).json()) as { tokens: { accessToken: string } };
    const res = await fetch(`${server.url}/api/workspaces/${IDS.workspaces.main}`, {
      method: 'PATCH',
      headers: { ...json, Authorization: `Bearer ${first.tokens.accessToken}` },
      body: JSON.stringify({ requireTwoFactor: true }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe('TWO_FACTOR_NOT_ENABLED');
  });
});
