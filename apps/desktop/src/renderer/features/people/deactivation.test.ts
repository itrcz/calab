import { create } from '@bufbuild/protobuf';
import { DeactivationBotAction, DeactivationBotEffectSchema, FormerMemberReason } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { setLocale } from '../../i18n';
import { deactivationDetails, deactivationSummary } from './deactivation';
import { formerReasonText } from './former';

const bot = (name: string, action: DeactivationBotAction) => create(DeactivationBotEffectSchema, { botUserId: name, name, action });

describe('deactivation texts (ADR-0197)', () => {
  it('lists the bots and the revoked invitations; nothing → no block', async () => {
    await setLocale('ru');
    expect(deactivationDetails([], 0)).toEqual([]);
    expect(deactivationDetails([bot('Сборщик', DeactivationBotAction.TOKEN_REVOKED), bot('Почта', DeactivationBotAction.REMOVED)], 3)).toEqual([
      'бот «Сборщик» потеряет токен',
      'бот «Почта» выйдет из пространства',
      'будут отозваны 3 приглашения, созданные сотрудником',
    ]);
    expect(deactivationDetails([], 5)).toEqual(['будет отозвано 5 приглашений, созданных сотрудником']);
  });

  it('summarises with plural forms', async () => {
    await setLocale('ru');
    expect(deactivationSummary('Сюта', [], 0)).toBe('Сюта: доступ отключён');
    expect(deactivationSummary('Сюта', [bot('a', DeactivationBotAction.TOKEN_REVOKED)], 1)).toBe('Сюта: доступ отключён · 1 бот без доступа · отозвано 1 приглашение');
    await setLocale('en');
    expect(deactivationSummary('Syuta', [bot('a', DeactivationBotAction.REMOVED), bot('b', DeactivationBotAction.TOKEN_REVOKED)], 2)).toBe(
      'Syuta: access disabled · 2 bots cut off · 2 invitations revoked',
    );
    await setLocale('ru');
  });

  it('a former-member reason newer than this client gets a neutral label, not «undefined»', async () => {
    await setLocale('ru');
    expect(formerReasonText(99 as unknown as FormerMemberReason)).toBe('не в пространстве');
    expect(formerReasonText(FormerMemberReason.DEACTIVATED)).toBe('отключён');
  });
});
