import { describe, expect, it } from 'vitest';
import { SET_PAGES, setPageOf, useTelSettingsUi } from './pages';

describe('the station settings pages (CBF-314 R4)', () => {
  it('four pages, and «Внутренние номера» fifth until R5', () => {
    expect(SET_PAGES.map((p) => p.id)).toEqual(['connection', 'inbound', 'recording', 'policy', 'numbers']);
  });

  it('the eight ids of before land on today’s pages; unknown — «Подключение»', () => {
    const old: Record<string, string> = {
      connection: 'connection',
      inbound: 'inbound',
      schedule: 'inbound',
      groups: 'inbound',
      ivr: 'inbound',
      numbers: 'numbers',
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
});
