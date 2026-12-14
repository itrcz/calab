import { describe, expect, it } from 'vitest';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { SET_PAGES, openTelephonySettings, setPageOf, useTelSettingsUi } from './pages';

describe('the station settings pages (CBF-314 R4, R5)', () => {
  it('four pages; «Внутренние номера» moved to «Сотрудники» (R5)', () => {
    expect(SET_PAGES.map((p) => p.id)).toEqual(['connection', 'inbound', 'recording', 'policy']);
  });

  it('the eight ids of before land on today’s pages; unknown — «Подключение»', () => {
    const old: Record<string, string> = {
      connection: 'connection',
      inbound: 'inbound',
      schedule: 'inbound',
      groups: 'inbound',
      ivr: 'inbound',
      numbers: 'people',
      recording: 'recording',
      policy: 'policy',
    };
    for (const [from, to] of Object.entries(old)) expect(setPageOf(from), from).toBe(to);
    expect(setPageOf('nonsense')).toBe('connection');
    expect(setPageOf('')).toBe('connection');
  });

  it('setPage takes an old id (a deep link, «Исправить» of a plan violation)', () => {
    useTelSettingsUi.getState().setPage('ivr');
    expect(useTelSettingsUi.getState().page).toBe('inbound');
    useTelSettingsUi.getState().setPage('policy');
    expect(useTelSettingsUi.getState().page).toBe('policy');
  });

  it('the old «numbers» opens «Сотрудники», the settings page stays as it was', () => {
    useTelephonyUi.getState().setPage('settings');
    useTelSettingsUi.getState().setPage('numbers');
    expect(useTelephonyUi.getState().page).toBe('people');
    expect(useTelSettingsUi.getState().page).toBe('policy');
  });

  it('a link to the old «numbers» (onboarding step 3, a plan violation, a deep link) lands on «Сотрудники»', () => {
    useTelephonyUi.getState().setPage('calls');
    openTelephonySettings('numbers');
    expect(useTelephonyUi.getState().page).toBe('people');
  });
});
