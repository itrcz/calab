import { describe, expect, it } from 'vitest';
import { sectionPage, telPageOf, useTelephonyUi } from './telephonyUi';

describe('«Телефония» pages (ADR-0193)', () => {
  it('saved ids from before: «Недавние» and the removed «Набор» are «Звонки»; unknown too', () => {
    expect(telPageOf('recents')).toBe('calls');
    expect(telPageOf('dial')).toBe('calls');
    expect(telPageOf('nonsense')).toBe('calls');
    expect(telPageOf(undefined)).toBe('calls');
    for (const p of ['calls', 'now', 'people', 'contacts', 'settings'] as const) expect(telPageOf(p)).toBe(p);
  });

  it('setPage takes an old id (a history entry replayed)', () => {
    useTelephonyUi.getState().setPage('people');
    useTelephonyUi.getState().setPage('dial');
    expect(useTelephonyUi.getState().page).toBe('calls');
    useTelephonyUi.getState().setPage('recents');
    expect(useTelephonyUi.getState().page).toBe('calls');
  });

  it('the page shown: nothing connected → the settings; «Сейчас» and the settings only with MANAGE_INTEGRATIONS', () => {
    expect(sectionPage('people', false, true)).toBe('settings');
    expect(sectionPage('now', true, false)).toBe('calls');
    expect(sectionPage('settings', true, false)).toBe('calls');
    expect(sectionPage('now', true, true)).toBe('now');
    expect(sectionPage('people', true, false)).toBe('people');
    // CBF-314 R3: «Сейчас» for VIEW_JOURNALS without MANAGE_INTEGRATIONS; the settings still not.
    expect(sectionPage('now', true, false, true)).toBe('now');
    expect(sectionPage('settings', true, false, true)).toBe('calls');
  });

  it('a focus request of the «Позвонить» field counts up and carries the text', () => {
    const n = useTelephonyUi.getState().callFocus.n;
    useTelephonyUi.getState().focusCall('+7 916');
    expect(useTelephonyUi.getState().callFocus).toEqual({ n: n + 1, text: '+7 916' });
  });
});
