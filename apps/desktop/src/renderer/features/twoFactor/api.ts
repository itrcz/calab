import * as p from '@calaba/protocol';
import { body, call } from '../../lib/api/client';

/**
 * Two-factor authentication routes (ADR-0178, docs/05). The account routes are global — open to a
 * member a workspace locked out. A wrong code: 422 CODE_INVALID; 5 code checks per 15 minutes: 429.
 */
export const twoFactorApi = {
  status: () => call('GET', '/api/me/two-factor', p.TwoFactorStatusSchema),
  /** Needs a password confirmation within 5 minutes (403 RECENT_AUTH_REQUIRED). */
  setup: () => call('POST', '/api/me/two-factor/setup', p.TwoFactorSetupResponseSchema, {}),
  confirm: (code: string) => call('POST', '/api/me/two-factor/confirm', p.TwoFactorConfirmResponseSchema, body(p.TwoFactorCodeRequestSchema, { code })),
  regenerate: (code: string) =>
    call('POST', '/api/me/two-factor/recovery-codes', p.TwoFactorConfirmResponseSchema, body(p.TwoFactorCodeRequestSchema, { code })),
  disable: (password: string, code: string) =>
    call('POST', '/api/me/two-factor/disable', p.TwoFactorStatusSchema, body(p.DisableTwoFactorRequestSchema, { password, code })),
  /** MANAGE_WORKSPACE: the people of the workspace without a confirmed factor. */
  summary: (workspaceId: string) => call('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/two-factor/summary`, p.WorkspaceTwoFactorSummarySchema),
};

export const TWO_FACTOR_KEY = ['two-factor'] as const;
export const twoFactorSummaryKey = (workspaceId: string): readonly string[] => ['two-factor-summary', workspaceId];
