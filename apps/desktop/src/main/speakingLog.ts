import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import log from 'electron-log/main';
import { parseSpeakingLogBatch, type SpeakingLogEvent } from '../shared/speakingLog';
import { getSettings } from './settings';

/**
 * Bounded opt-in local speaking activity writer (userData/logs/speaking-YYYY-MM-DD.jsonl).
 * Only writes when `settings.speakingLog` (or `CALABA_SPEAKING_LOG=1`) is enabled.
 * Files are created with 0o600 permissions, capped per day, refused on symlinks, and pruned
 * after RETENTION_DAYS so local disk usage stays bounded.
 */

export const MAX_DAILY_BYTES = 4 * 1024 * 1024;
export const RETENTION_DAYS = 7;

const SPEAKING_FILE_RE = /^speaking-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;

/** Local calendar day key (`YYYY-MM-DD`) for a Unix ms timestamp. */
export function localDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayToUtcMs(dayKey: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = Date.UTC(y, mo - 1, d);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return utc;
}

function eventTimestampMs(ev: SpeakingLogEvent): number {
  return ev.type === 'speak' ? ev.start_ms : ev.ts_ms;
}

export interface SpeakingLogWriterOptions {
  maxDailyBytes?: number;
  retentionDays?: number;
  onWarn?: (message: string, err?: unknown) => void;
}

export class SpeakingLogWriter {
  private readonly maxDailyBytes: number;
  private readonly retentionDays: number;
  private readonly onWarn: (message: string, err?: unknown) => void;
  private lastPrunedDay = '';
  private capWarnedDay = '';
  private errorWarned = false;

  constructor(
    private readonly logsDir: string,
    options: SpeakingLogWriterOptions = {},
  ) {
    this.maxDailyBytes = options.maxDailyBytes ?? MAX_DAILY_BYTES;
    this.retentionDays = options.retentionDays ?? RETENTION_DAYS;
    this.onWarn = options.onWarn ?? ((msg, err) => log.warn('[speaking-log]', msg, err ?? ''));
  }

  /** Appends validated events to daily JSONL files; returns the number of lines written. */
  append(events: readonly SpeakingLogEvent[]): number {
    if (events.length === 0) return 0;

    // Group contiguous events by local day so each day opens the file once per batch.
    const byDay = new Map<string, string[]>();
    for (const ev of events) {
      const day = localDayKey(eventTimestampMs(ev));
      const lines = byDay.get(day);
      const encoded = `${JSON.stringify(ev)}\n`;
      if (lines) lines.push(encoded);
      else byDay.set(day, [encoded]);
    }

    let written = 0;
    try {
      mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      this.warnOnce('mkdir failed', err);
      return 0;
    }

    for (const [day, lines] of byDay) {
      this.maybePrune(day);
      written += this.appendForDay(day, lines);
    }
    return written;
  }

  /** Removes speaking-YYYY-MM-DD.jsonl files older than retentionDays (never touches other logs). */
  prune(referenceDay: string): string[] {
    const refMs = dayToUtcMs(referenceDay);
    if (refMs === null) return [];
    const removed: string[] = [];
    let entries: string[];
    try {
      entries = readdirSync(this.logsDir);
    } catch {
      return removed;
    }
    for (const name of entries) {
      const m = SPEAKING_FILE_RE.exec(name);
      if (!m?.[1] || !m[2] || !m[3]) continue;
      const fileMs = dayToUtcMs(`${m[1]}-${m[2]}-${m[3]}`);
      if (fileMs === null) continue;
      const ageDays = Math.floor((refMs - fileMs) / DAY_MS);
      if (ageDays <= this.retentionDays) continue;
      const fullPath = join(this.logsDir, name);
      try {
        const st = lstatSync(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        rmSync(fullPath, { force: true });
        removed.push(name);
      } catch {
        // Ignore individual removal failures.
      }
    }
    return removed;
  }

  private maybePrune(day: string): void {
    if (day === this.lastPrunedDay) return;
    this.lastPrunedDay = day;
    this.prune(day);
  }

  private appendForDay(day: string, lines: readonly string[]): number {
    const filePath = join(this.logsDir, `speaking-${day}.jsonl`);
    try {
      const existing = lstatSync(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        this.warnOnce(`refusing non-regular file ${filePath}`);
        return 0;
      }
    } catch {
      // File does not exist yet.
    }

    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollow;
    let fd: number | null = null;
    try {
      fd = openSync(filePath, flags, 0o600);
      const st = fstatSync(fd);
      if (!st.isFile()) return 0;
      if (process.platform !== 'win32') {
        try {
          fchmodSync(fd, 0o600);
        } catch {
          // Best-effort permission tightening.
        }
      }

      let currentSize = st.size;
      const toWrite: Buffer[] = [];
      let count = 0;
      for (const line of lines) {
        const buf = Buffer.from(line, 'utf8');
        if (currentSize + buf.length > this.maxDailyBytes) {
          if (this.capWarnedDay !== day) {
            this.capWarnedDay = day;
            this.onWarn(`daily cap reached (${this.maxDailyBytes} bytes) for ${day}`);
          }
          break;
        }
        currentSize += buf.length;
        toWrite.push(buf);
        count++;
      }
      if (toWrite.length === 0) return 0;
      const combined = toWrite.length === 1 ? toWrite[0] : Buffer.concat(toWrite);
      if (combined) writeSync(fd, combined);
      return count;
    } catch (err) {
      this.warnOnce('append failed', err);
      return 0;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  private warnOnce(message: string, err?: unknown): void {
    if (this.errorWarned) return;
    this.errorWarned = true;
    this.onWarn(message, err);
  }
}

let singleton: SpeakingLogWriter | null = null;

function writer(): SpeakingLogWriter {
  singleton ??= new SpeakingLogWriter(join(app.getPath('userData'), 'logs'));
  return singleton;
}

/** IPC handler entry point: silently drops everything unless speakingLog is opted in. */
export function writeSpeakingLog(raw: unknown): number {
  if (!getSettings().speakingLog) return 0;
  const events = parseSpeakingLogBatch(raw);
  if (events.length === 0) return 0;
  return writer().append(events);
}

/** Test hook: resets the cached singleton writer. */
export function resetSpeakingLogWriterForTest(): void {
  singleton = null;
}
