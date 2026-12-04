import { describe, expect, it } from 'vitest';
import { ru } from '../../i18n/ru';
import type { PresenterSummary } from '../../lib/media/streamQualityWire';
import type { VerdictCode } from '../../lib/media/streamVerdict';
import { qualityReport, rateWords, receivedLines, secondaryLine, sentLines, sfuLine, verdictLines } from './streamQualityText';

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
    expect(lines.join('\n')).toContain('пресет «720p»');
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
  });
});
