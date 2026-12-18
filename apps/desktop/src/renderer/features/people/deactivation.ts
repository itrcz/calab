import { DeactivationBotAction, type DeactivationBotEffect } from '@calaba/protocol';
import { plural, t } from '../../i18n';

/*
 * What disabling a member's access does besides removing them (ADR-0197): their bots lose the
 * token or leave, the invitations they created are revoked. Pure texts for the confirmation and
 * the toast after it.
 */

/** The lines of the confirmation's «Заодно:» block; empty = no block. */
export function deactivationDetails(bots: readonly DeactivationBotEffect[], revokedInvites: number): string[] {
  const out = bots.flatMap((b) =>
    b.action === DeactivationBotAction.TOKEN_REVOKED
      ? [t('deactivate.botRevoked', { name: b.name })]
      : b.action === DeactivationBotAction.REMOVED
        ? [t('deactivate.botRemoved', { name: b.name })]
        : [],
  );
  if (revokedInvites > 0) out.push(plural('deactivate.invites', revokedInvites));
  return out;
}

/** The toast after it: «Имя: доступ отключён · 2 бота без доступа · отозвано 3 приглашения». */
export function deactivationSummary(name: string, bots: readonly DeactivationBotEffect[], revokedInvites: number): string {
  const affected = bots.filter((b) => b.action !== DeactivationBotAction.UNSPECIFIED).length;
  return [
    t('deactivate.done', { name }),
    ...(affected > 0 ? [plural('deactivate.sumBots', affected)] : []),
    ...(revokedInvites > 0 ? [plural('deactivate.sumInvites', revokedInvites)] : []),
  ].join(' · ');
}
