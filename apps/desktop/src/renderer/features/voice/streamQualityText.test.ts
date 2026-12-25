import { describe, expect, it } from 'vitest';
import { ScreenSharePreset } from '@calaba/protocol';
import { de } from '../../i18n/de';
import { en } from '../../i18n/en';
import { es } from '../../i18n/es';
import { ru } from '../../i18n/ru';
import { zhCN } from '../../i18n/zh-CN';
import { shareLimits, type ShareMode, type ShareModeState } from '../../lib/media/shareModeState';
import type { PresenterSummary } from '../../lib/media/streamQualityWire';
import type { VerdictCode } from '../../lib/media/streamVerdict';
import { modeControl, modeWords, qualityReport, rateWords, receivedLines, secondaryLine, sentLines, sfuLine, verdictLines, verdictShown } from './streamQualityText';

const CODES: VerdictCode[] = ['measuring', 'presenter_cpu', 'presenter_network', 'viewer_network', 'viewer_cpu', 'wrong_layer', 'viewer_cap', 'no_presenter_data', 'as_configured'];

const summary: PresenterSummary = {
  sid: 'TR_x',
  codec: 'H264',
  profile: 'High',
  encoder: 'VideoToolbox',
  hw: true,
  captureWidth: 1104,
  captureHeight: 720,
  preset: 2,
  fpsCap: 15,
  hint: 'detail',
  limitation: 'cpu',
  uplinkKbps: 3200,
  rttMs: 31,
  lossPct: 0.4,
  sfu: ['h', 'q'],
  mismatch: false,
  layers: [
    { rid: 'h', on: true, width: 1104, height: 720, fps: 15, kbps: 1200, targetKbps: 1400 },
    { rid: 'q', on: false, width: 552, height: 360, fps: 0, kbps: 0, targetKbps: 350 },
  ],
};

describe('verdict words', () => {
  it('has a title and advice for every code, both roles, and a short name for the secondary', () => {
    const dict = ru as unknown as Record<string, unknown>;
    for (const code of CODES) {
      for (const role of ['viewer', 'presenter'] as const) {
        for (const raise of ['preset', 'motion', null] as const) {
          const { title, advice } = verdictLines({ primary: code, secondary: null, raise }, role);
          expect(title).not.toMatch(/^sq\./);
          expect(advice).not.toMatch(/^sq\./);
        }
      }
      expect(dict[`sq.short.${code}`]).toBeTypeOf('string');
    }
    expect(verdictLines({ primary: 'presenter_cpu', secondary: null, raise: null }, 'viewer').title).toBe('Проблема на стороне ведущего: компьютер не успевает кодировать');
    expect(verdictLines({ primary: 'presenter_cpu', secondary: null, raise: null }, 'presenter').title).toBe('Ваш компьютер не успевает кодировать стрим');
    expect(secondaryLine({ primary: 'viewer_network', secondary: 'no_presenter_data', raise: null })).toBe('Ещё: нет данных ведущего');
  });
});

describe('values', () => {
  it('words bitrates', () => {
    expect(rateWords(850)).toBe('850 кбит/с');
    expect(rateWords(1234)).toMatch(/^1,2 Мбит\/с$/);
    expect(rateWords(null)).toBe('—');
  });

  it('lists what arrives', () => {
    const lines = receivedLines(
      { kbps: 1200, codec: 'H264', profile: null, decoder: 'VideoToolbox', powerEfficient: true, width: 1104, height: 720, fps: 15, packetsLost: 0, framesDropped: 0, jitterMs: 4 },
      { spanSec: 10, lossPct: 3, jitterMs: 4, frozenShare: 0, freezes: 2, droppedPct: 0, undecodedPct: 0, decodeMsPerFrame: 2.5, nackPerSec: 0, height: 720, maxHeight: 720, framesReceived: 150, fps: 15, kbps: 1200 },
      true,
      { width: 1920, height: 1252 },
    );
    expect(lines[0]).toBe('1104×720, 15 кадр/с');
    expect(lines[1]).toBe('1,2 Мбит/с');
    expect(lines[2]).toBe('потери 3 % · джиттер 4 мс');
    expect(lines).toContain('H264 · аппаратный декодер');
    expect(lines).toContain('на экране 1920×1252');
    expect(lines.join('\n')).toContain('зависаний: 2');
  });

  it('lists what the presenter sends, or says there is no data', () => {
    const lines = sentLines(summary, 'viewer');
    expect(lines.slice(0, 2)).toEqual(['1104×720, 15 кадр/с', '1,2 Мбит/с из 1,4 Мбит/с']);
    expect(lines).toContain('канал ≈ 3,2 Мбит/с');
    expect(lines).toContain('потери 0,4 % · задержка 31 мс');
    expect(lines).toContain('превью: выкл');
    expect(lines).toContain('упирается в процессор');
    expect(lines).toContain('H264 High · аппаратный кодек');
    // The chosen mode is its own line, apart from what is really sent and received (CBF-338).
    expect(lines).toContain('захват 1104×720');
    expect(lines.at(-1)).toBe('Режим ведущего: 720p · 15 кадров/с');
    expect(sentLines({ ...summary, preset: 1, fpsCap: 5 }, 'viewer').at(-1)).toBe('Режим ведущего: Экономия · до 5 кадров/с');
    // The presenter's own panel shows the mode in the mode block, not in the list.
    expect(sentLines(summary, 'presenter').join('\n')).not.toContain('Режим');
    expect(sentLines(null, 'viewer')).toEqual(['Нет данных: у ведущего старая версия']);
    expect(sfuLine(summary)).toBe('Сервер просит: полный, превью');
    expect(sfuLine({ ...summary, sfu: [] })).toBe('Сервер не просит ни одного слоя');
  });
});

describe('qualityReport', () => {
  it('has both sides raw numbers, codes, version and ICE', () => {
    const text = qualityReport({
      role: 'viewer',
      app: '3.9.0',
      platform: 'darwin',
      at: new Date('2026-12-04T10:00:00Z'),
      trackSid: 'TR_x',
      verdict: { primary: 'presenter_cpu', secondary: 'viewer_network', raise: null },
      inbound: { kbps: 1200, codec: 'H264', profile: 'High', decoder: 'VideoToolbox', powerEfficient: true, width: 1104, height: 720, fps: 15, packetsLost: 3, framesDropped: 1, jitterMs: 4, packetsReceived: 997 },
      window: { spanSec: 10, lossPct: 3, jitterMs: 4, frozenShare: 0.1, freezes: 2, droppedPct: 1, undecodedPct: 0, decodeMsPerFrame: 2.5, nackPerSec: 1, height: 720, maxHeight: 720, framesReceived: 150, fps: 15, kbps: 1200 },
      decoderHw: true,
      element: { width: 1920, height: 1252 },
      viewerCap: 'auto',
      ice: 'host → host, UDP',
      rttMs: 31,
      downKbps: 1300,
      summary,
      summaryAgeSec: 12,
      viewers: null,
    });
    expect(text).toContain('app 3.9.0 (darwin)');
    expect(text).toContain('verdict presenter_cpu + viewer_network');
    expect(text).toContain('ice host → host, UDP');
    expect(text).toContain('recv 1104x720@15 H264 High 1200 kbps dec=VideoToolbox hw=1 element=1920x1252 cap=auto');
    expect(text).toContain('loss=3.00%');
    expect(text).toContain('presenter H264 High enc=VideoToolbox hw=1');
    expect(text).toContain('lim=cpu');
    expect(text).toContain('  q:off 552x360@0 0/350 kbps');
    expect(text).toContain('age=12 s');
    expect(text).not.toContain('\nmode ');
  });

  it('the presenter’s report carries the mode state (CBF-338)', () => {
    const base = { role: 'presenter' as const, app: '4.49.0', platform: 'darwin', at: new Date('2026-12-22T10:00:00Z'), trackSid: 'TR_x', verdict: { primary: 'as_configured' as const, secondary: null, raise: null }, inbound: null, window: null, decoderHw: null, element: null, viewerCap: 'auto', ice: null, rttMs: null, downKbps: null, summary: { ...summary, preset: 1, fpsCap: 5 }, summaryAgeSec: null, viewers: 2 };
    expect(qualityReport({ ...base, mode: { ...state(H720), current: ECONOMY } })).toContain('\nmode 1@5 · started 2@15\n');
    expect(qualityReport({ ...base, mode: { ...state(H720), current: ECONOMY } })).toContain('preset=1 fpsCap=5');
    expect(qualityReport({ ...base, mode: { ...state(H720), pending: ECONOMY } })).toContain('mode 2@15 · started 2@15 · applying 1@5');
    expect(qualityReport({ ...base, mode: { ...state(H720), error: 'diverged', actual: { captureFps: 5, maxFramerate: 15, maxBitrate: 1_400_000, frame: { width: 1488, height: 864 } } } })).toContain('· diverged · actual capture=5 fps enc=15 fps/1400 kbps 1488x864');
  });
});

const ECONOMY: ShareMode = { preset: ScreenSharePreset.ECONOMY, fps: 5 };
const H720: ShareMode = { preset: ScreenSharePreset.H720, fps: 15 };
const H1080: ShareMode = { preset: ScreenSharePreset.H1080, fps: 15 };
const FREE = shareLimits(ScreenSharePreset.ORIGINAL, undefined, undefined);
const state = (original: ShareMode): ShareModeState => ({ original, current: original, pending: null, error: null, actual: null, supported: true });

describe('the presenter’s mode block (CBF-338, the spec’s «Пример на экране ведущего»)', () => {
  it('before: the mode, «Включить экономию» and whom it touches', () => {
    expect(modeControl(state(H720), FREE)).toEqual({
      label: 'Выбранный режим: 720p · 15 кадров/с',
      action: { kind: 'economy', label: 'Включить экономию' },
      busy: false,
      hint: 'Для всех зрителей · до 720p и 5 кадров/с. Движение станет менее плавным',
      note: null,
      error: null,
    });
    expect(modeWords({ preset: ScreenSharePreset.ORIGINAL, fps: 30 })).toBe('Максимум · 30 кадров/с');
    expect(modeWords({ preset: ScreenSharePreset.H720, fps: 3 })).toBe('720p · 3 кадра/с');
  });

  it('a stricter frame rate limit is the one shown', () => {
    const v = modeControl(state(H720), shareLimits(undefined, undefined, 3));
    expect(v.hint).toBe('Для всех зрителей · до 720p и 3 кадров/с. Движение станет менее плавным');
  });

  it('during: «Применяем…», busy — one button, no second action', () => {
    const v = modeControl({ ...state(H720), pending: ECONOMY }, FREE);
    expect(v).toMatchObject({ label: 'Выбранный режим: 720p · 15 кадров/с', busy: true, action: { kind: 'economy', label: 'Применяем…' }, error: null });
    expect(modeControl({ ...state(H720), current: ECONOMY, pending: H720 }, FREE)).toMatchObject({ busy: true, action: { kind: 'restore', label: 'Применяем…' }, hint: null });
  });

  it('after: «Экономия · до 5 кадров/с» and the way back, no «Включить экономию»', () => {
    expect(modeControl({ ...state(H720), current: ECONOMY }, FREE)).toEqual({
      label: 'Выбранный режим: Экономия · до 5 кадров/с',
      action: { kind: 'restore', label: 'Вернуть 720p · 15 кадров/с' },
      busy: false,
      hint: null,
      note: null,
      error: null,
    });
  });

  it('started in «Экономия»: no action at all', () => {
    expect(modeControl(state(ECONOMY), FREE)).toMatchObject({ label: 'Выбранный режим: Экономия · до 5 кадров/с', action: null, hint: null, note: null });
  });

  it('the starting mode is no longer allowed: the reason and the allowed mode', () => {
    const eco = { ...state(H1080), current: ECONOMY };
    expect(modeControl(eco, shareLimits(ScreenSharePreset.H720, undefined, undefined))).toMatchObject({
      action: { kind: 'restore', label: 'Вернуть 720p · 15 кадров/с' },
      note: 'Режим «1080p · 15 кадров/с» сейчас недоступен: его ограничивают настройки комнаты',
    });
    expect(modeControl(eco, shareLimits(undefined, ScreenSharePreset.ECONOMY, undefined))).toMatchObject({
      action: null,
      note: 'Режим «1080p · 15 кадров/с» сейчас недоступен: его ограничивает тариф',
    });
    // Returned to the allowed 720p: economy is on offer again, the reason stays.
    expect(modeControl({ ...state(H1080), current: H720 }, shareLimits(ScreenSharePreset.H720, undefined, undefined))).toMatchObject({
      action: { kind: 'economy' },
      note: 'Режим «1080p · 15 кадров/с» сейчас недоступен: его ограничивают настройки комнаты',
    });
  });

  it('a failed switch: the stream goes on, the same action is there; not undone — what is set and «Повторить»', () => {
    expect(modeControl({ ...state(H720), error: 'failed' }, FREE)).toMatchObject({ action: { kind: 'economy' }, error: 'Не удалось сменить режим. Показ продолжается' });
    const v = modeControl({ ...state(H720), error: 'diverged', actual: { captureFps: 5, maxFramerate: 15, maxBitrate: 1_400_000, frame: { width: 1488, height: 864 } } }, FREE);
    expect(v.action).toEqual({ kind: 'retry', label: 'Повторить' });
    expect(v.error).toMatch(/^Режим сменился не полностью\. Показ продолжается\. Сейчас: 1488×864 · захват до 5 кадров\/с · кодирование до 15 кадров\/с, до 1,4 Мбит\/с$/);
    expect(v.hint).toBeNull();
  });

  it('the retry of a mode applied only partly: «Применяем…» with the warning still there', () => {
    const actual = { captureFps: 5, maxFramerate: 15, maxBitrate: 1_400_000, frame: { width: 1488, height: 864 } };
    const v = modeControl({ ...state(H720), pending: ECONOMY, error: 'diverged', actual }, FREE);
    expect(v).toMatchObject({ busy: true, action: { label: 'Применяем…' }, hint: null });
    expect(v.error).toContain('Режим сменился не полностью. Показ продолжается. Сейчас: 1488×864');
  });

  it('while it is applied only partly, «всё в порядке» is not shown; a real cause is', () => {
    const shown = (diverged: boolean) => CODES.filter((primary) => verdictShown({ primary, secondary: null, raise: null }, diverged));
    expect(shown(false)).toEqual(CODES);
    expect(shown(true)).toEqual(CODES.filter((c) => c !== 'as_configured' && c !== 'measuring'));
  });

  it('a client that cannot switch says so and offers nothing', () => {
    const v = modeControl({ ...state(H720), supported: false }, FREE);
    expect(v.action).toBeNull();
    expect(v.note).toContain('режим нельзя сменить во время показа');
  });

  it('with «Экономия» on, the advice does not tell to turn it on again', () => {
    for (const code of ['presenter_cpu', 'presenter_network'] as const) {
      const v = { primary: code, secondary: null, raise: null };
      expect(verdictLines(v, 'presenter').advice).toContain('Включите экономию');
      expect(verdictLines(v, 'presenter', true).advice).not.toMatch(/экономи|sq\./i);
      expect(verdictLines(v, 'viewer', true)).toEqual(verdictLines(v, 'viewer'));
    }
  });

  it('a viewer whose own link lags is told to lower the quality for themselves only', () => {
    expect(verdictLines({ primary: 'viewer_network', secondary: null, raise: null }, 'viewer').advice).toContain('выберите качество ниже в меню качества — это изменит стрим только у вас');
  });

  it('every locale has the mode strings with the same placeholders', () => {
    for (const dict of [en, de, es, zhCN] as Array<Record<string, unknown>>) {
      for (const [k, v] of Object.entries(ru)) {
        if (!k.startsWith('sq.mode.') && !k.startsWith('sq.ownDoEco.') && k !== 'sq.upTo') continue;
        expect(dict[k], k).toBeTypeOf('string');
        expect(((dict[k] as string).match(/\{\w+\}/g) ?? []).sort(), k).toEqual(((v as string).match(/\{\w+\}/g) ?? []).sort());
      }
    }
  });
});
