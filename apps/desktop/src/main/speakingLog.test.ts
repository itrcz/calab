import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakingLogEvent } from '../shared/speakingLog';

const env = { dir: '', speakingLog: false };

vi.mock('electron', () => ({
  app: { getPath: () => env.dir, isPackaged: false, setLoginItemSettings: () => undefined },
}));
vi.mock('electron-log/main', () => ({
  default: { info: () => undefined, warn: () => undefined, error: () => undefined },
}));
vi.mock('./settings', () => ({
  getSettings: () => ({ speakingLog: env.speakingLog }),
}));

const { SpeakingLogWriter, localDayKey, resetSpeakingLogWriterForTest, writeSpeakingLog } = await import('./speakingLog');

function noonLocalMs(y: number, m: number, d: number): number {
  return new Date(y, m - 1, d, 12, 0, 0, 0).getTime();
}

describe('main speaking log writer', () => {
  beforeEach(() => {
    env.dir = mkdtempSync(join(tmpdir(), 'calab-speaking-log-'));
    env.speakingLog = false;
    resetSpeakingLogWriterForTest();
  });

  afterEach(() => {
    resetSpeakingLogWriterForTest();
    rmSync(env.dir, { recursive: true, force: true });
  });

  it('writes JSONL under logs/speaking-YYYY-MM-DD.jsonl with 0o600 permissions', () => {
    const logsDir = join(env.dir, 'logs');
    const writer = new SpeakingLogWriter(logsDir, { onWarn: () => undefined });
    const t0 = noonLocalMs(2026, 12, 2);
    const events: SpeakingLogEvent[] = [
      {
        v: 1,
        type: 'room_enter',
        ts_ms: t0,
        room_id: 'r1',
        room_name: 'Product',
        participants: [
          { id: 'u1', name: 'Alice', self: true },
          { id: 'u2', name: 'Bob', self: false },
        ],
      },
      {
        v: 1,
        type: 'speak',
        start_ms: t0 + 1000,
        end_ms: t0 + 4500,
        room_id: 'r1',
        room_name: 'Product',
        user_id: 'u2',
        name: 'Bob',
        self: false,
      },
      {
        v: 1,
        type: 'room_leave',
        ts_ms: t0 + 10_000,
        room_id: 'r1',
        room_name: 'Product',
      },
    ];

    expect(writer.append(events)).toBe(3);

    const file = join(logsDir, `speaking-${localDayKey(t0)}.jsonl`);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const lines = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as SpeakingLogEvent);
    expect(lines).toEqual(events);
  });

  it('enforces the per-day byte cap and warns once per day', () => {
    const logsDir = join(env.dir, 'logs');
    const warnings: string[] = [];
    const writer = new SpeakingLogWriter(logsDir, {
      maxDailyBytes: 180,
      onWarn: (msg) => warnings.push(msg),
    });
    const t0 = noonLocalMs(2026, 12, 2);
    const ev: SpeakingLogEvent = {
      v: 1,
      type: 'room_leave',
      ts_ms: t0,
      room_id: 'room-cap',
      room_name: 'Design Room',
    };

    expect(writer.append([ev, ev, ev, ev])).toBe(1);
    expect(writer.append([ev])).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('daily cap reached');
  });

  it('prunes old speaking logs past retentionDays while keeping recent ones and main.log', () => {
    const logsDir = join(env.dir, 'logs');
    const writer = new SpeakingLogWriter(logsDir, { retentionDays: 7, onWarn: () => undefined });
    const tToday = noonLocalMs(2026, 12, 10);

    // Trigger mkdir + populate old and recent files.
    writer.append([{ v: 1, type: 'room_leave', ts_ms: tToday, room_id: 'r1', room_name: 'R' }]);
    writeFileSync(join(logsDir, 'speaking-2026-12-01.jsonl'), '{}\n'); // 9 days old -> pruned
    writeFileSync(join(logsDir, 'speaking-2026-12-02.jsonl'), '{}\n'); // 8 days old -> pruned
    writeFileSync(join(logsDir, 'speaking-2026-12-03.jsonl'), '{}\n'); // 7 days old -> kept
    writeFileSync(join(logsDir, 'main.log'), 'hello\n');

    const removed = writer.prune('2026-12-10');
    expect(removed.sort()).toEqual(['speaking-2026-12-01.jsonl', 'speaking-2026-12-02.jsonl']);
    expect(existsSync(join(logsDir, 'speaking-2026-12-03.jsonl'))).toBe(true);
    expect(existsSync(join(logsDir, 'speaking-2026-12-10.jsonl'))).toBe(true);
    expect(existsSync(join(logsDir, 'main.log'))).toBe(true);
  });

  it('refuses to write through a symlinked speaking log path', () => {
    if (process.platform === 'win32') return;
    const logsDir = join(env.dir, 'logs');
    const target = join(env.dir, 'outside.txt');
    writeFileSync(target, 'untouched');
    const writer = new SpeakingLogWriter(logsDir, { onWarn: () => undefined });
    const t0 = noonLocalMs(2026, 12, 2);
    // Create dir first via another day, then plant symlink for target day.
    writer.append([{ v: 1, type: 'room_leave', ts_ms: noonLocalMs(2026, 12, 1), room_id: 'r0', room_name: 'R0' }]);
    symlinkSync(target, join(logsDir, 'speaking-2026-12-02.jsonl'));

    expect(writer.append([{ v: 1, type: 'room_leave', ts_ms: t0, room_id: 'r1', room_name: 'R1' }])).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });

  it('writeSpeakingLog is a strict no-op when settings.speakingLog is off', () => {
    const t0 = noonLocalMs(2026, 12, 2);
    const payload = [{ v: 1, type: 'room_leave', ts_ms: t0, room_id: 'r1', room_name: 'Product' }];

    env.speakingLog = false;
    expect(writeSpeakingLog(payload)).toBe(0);
    expect(existsSync(join(env.dir, 'logs'))).toBe(false);

    env.speakingLog = true;
    expect(writeSpeakingLog(payload)).toBe(1);
    expect(existsSync(join(env.dir, 'logs', 'speaking-2026-12-02.jsonl'))).toBe(true);
  });
});
