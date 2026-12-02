import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import type { AppSettings } from '../shared/ipc';
import { DEFAULT_UPDATE_CHANNEL, parseUpdateChannel } from '../shared/updateFeed';

/**
 * Device-level app settings (userData/settings.json). Configuration comes from
 * env / build-time env only — no hosts are hard-coded (CLAUDE.md):
 * CALABA_SERVER_URL at runtime, MAIN_VITE_DEFAULT_SERVER_URL at build time.
 */
function defaultServerUrl(): string {
  const url = process.env['CALABA_SERVER_URL'] ?? import.meta.env.MAIN_VITE_DEFAULT_SERVER_URL ?? '';
  return normalizeServerUrl(url);
}

export function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return undefined;
}

const DEFAULTS = (): AppSettings => ({
  serverUrl: defaultServerUrl(),
  updateUrl: process.env['CALABA_UPDATE_URL'] ?? import.meta.env.MAIN_VITE_UPDATE_FEED ?? '',
  autostart: false,
  autoUpdate: true,
  autoCheckUpdates: true,
  // Installs from before 3.1.3 have no key: they get GitHub too (owner 12.10).
  updateChannel: DEFAULT_UPDATE_CHANNEL,
  closeToTray: true,
  monoTrayIcon: false,
  confirmQuitInCall: true,
  trayHintShown: false,
  speakingLog: false,
});

let cache: AppSettings | null = null;
let storedSpeakingLog = false;

function file(): string {
  return join(app.getPath('userData'), 'settings.json');
}

export function getSettings(): AppSettings {
  if (cache) return cache;
  let stored: Partial<AppSettings> = {};
  try {
    stored = JSON.parse(readFileSync(file(), 'utf8')) as Partial<AppSettings>;
  } catch {
    // first run or corrupt file → defaults
  }
  cache = { ...DEFAULTS(), ...stored };
  // Retired setting (ADR-0075: vibrancy is always on): drop it from old files.
  delete (cache as unknown as Record<string, unknown>)['windowTranslucency'];
  // A hand-edited / unknown value → the default (never a URL: the sources are pinned at build time).
  cache.updateChannel = parseUpdateChannel(cache.updateChannel);
  storedSpeakingLog = (stored as Record<string, unknown>)['speakingLog'] === true;
  // Explicit env wins over a stored value (tests, staging builds, opt-in local tools).
  if (process.env['CALABA_SERVER_URL']) cache.serverUrl = defaultServerUrl();
  const envSpeakingLog = parseEnvBool(process.env['CALABA_SPEAKING_LOG']);
  cache.speakingLog = envSpeakingLog ?? storedSpeakingLog;
  return cache;
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const prev = getSettings();
  if (patch.speakingLog !== undefined) storedSpeakingLog = patch.speakingLog;
  const persisted: AppSettings = { ...prev, ...patch, speakingLog: storedSpeakingLog };
  persisted.serverUrl = normalizeServerUrl(persisted.serverUrl);
  const envSpeakingLog = parseEnvBool(process.env['CALABA_SPEAKING_LOG']);
  const next: AppSettings = { ...persisted, speakingLog: envSpeakingLog ?? storedSpeakingLog };
  cache = next;
  const f = file();
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(`${f}.tmp`, JSON.stringify(persisted, null, 2));
  renameSync(`${f}.tmp`, f);
  if (patch.autostart !== undefined && app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: next.autostart });
  }
  return next;
}
