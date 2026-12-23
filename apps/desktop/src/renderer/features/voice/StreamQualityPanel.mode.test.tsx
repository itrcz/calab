// @vitest-environment jsdom
import { ScreenSharePreset } from '@calaba/protocol';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareMode, ShareModeState } from '../../lib/media/shareModeState';

/**
 * CBF-338: the presenter's mode block of «Качество стрима» through the states of the spec's table
 * («До смены» / «Во время смены» / «После смены» / «После возврата»), the failure states, and the
 * render budget — a stats tick or a viewers count change does not render it.
 */
const calls: string[] = [];
vi.mock('../../services/voice', () => ({
  voice: {
    streamEconomy: () => calls.push('economy'),
    streamRestoreMode: () => calls.push('restore'),
    streamRetryMode: () => calls.push('retry'),
    streamSummary: () => null,
    streamVideo: () => null,
    connectionPath: () => null,
  },
}));
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;

const ECONOMY: ShareMode = { preset: ScreenSharePreset.ECONOMY, fps: 5 };
const H720: ShareMode = { preset: ScreenSharePreset.H720, fps: 15 };
const base: ShareModeState = { original: H720, current: H720, pending: null, error: null, actual: null, supported: true };

let host: HTMLElement | null = null;
let root: Root | null = null;
let commits = 0;

async function setMode(mode: ShareModeState | undefined): Promise<void> {
  const { useVoice } = await import('../../stores/voice');
  act(() => {
    useVoice.setState((s) => ({ myStream: { sourceName: 'Таблица', hasAudio: true, audioError: null, viewers: 2, ...s.myStream, preset: mode?.current.preset ?? ScreenSharePreset.H720, ...(mode ? { mode } : {}), grantedFps: 0 } }));
  });
}

async function mount(mode: ShareModeState | undefined): Promise<void> {
  await setMode(mode);
  const { OwnMode } = await import('./StreamQualityPanel');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <Profiler id="mode" onRender={() => commits++}>
        <OwnMode />
      </Profiler>,
    ),
  );
}

const block = (): HTMLElement | null => document.querySelector('[data-testid=stream-quality-mode]');
const button = (): HTMLButtonElement | null => document.querySelector('[data-testid=stream-quality-mode-action]');
const text = (): string => block()?.textContent ?? '';

beforeEach(() => {
  calls.length = 0;
  commits = 0;
});
afterEach(async () => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  const { useVoice } = await import('../../stores/voice');
  useVoice.setState({ myStream: null });
});

describe('the presenter’s mode block', () => {
  it('before → applying → after → back: one button in one place, a second press starts nothing', async () => {
    await mount(base);
    expect(text()).toContain('Выбранный режим: 720p · 15 кадров/с');
    expect(text()).toContain('Для всех зрителей · до 720p и 5 кадров/с. Движение станет менее плавным');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    expect(button()?.textContent).toBe('Включить экономию');
    act(() => button()?.click());
    expect(calls).toEqual(['economy']);

    // The service's state while it applies: «Применяем…», the button does not take a press.
    await setMode({ ...base, pending: ECONOMY });
    expect(button()?.textContent).toBe('Применяем…');
    expect(button()?.disabled).toBe(true);
    expect(button()?.getAttribute('aria-busy')).toBe('true');
    act(() => button()?.click());
    expect(calls).toEqual(['economy']);

    await setMode({ ...base, current: ECONOMY });
    expect(text()).toContain('Выбранный режим: Экономия · до 5 кадров/с');
    expect(text()).not.toContain('Включить экономию');
    expect(text()).not.toContain('Для всех зрителей');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    expect(button()?.textContent).toBe('Вернуть 720p · 15 кадров/с');
    act(() => button()?.click());
    expect(calls).toEqual(['economy', 'restore']);

    await setMode(base);
    expect(text()).toContain('Выбранный режим: 720p · 15 кадров/с');
    expect(button()?.textContent).toBe('Включить экономию');
  });

  it('reopened during a switch, it shows the switch — the state lives in the store, not in the panel', async () => {
    await mount({ ...base, pending: ECONOMY });
    expect(button()?.textContent).toBe('Применяем…');
    act(() => root?.unmount());
    await setMode({ ...base, current: ECONOMY });
    const { OwnMode } = await import('./StreamQualityPanel');
    root = createRoot(host as HTMLElement);
    act(() => root?.render(<OwnMode />));
    expect(button()?.textContent).toBe('Вернуть 720p · 15 кадров/с');
  });

  it('a failed switch says the stream goes on; one that was not undone shows what is set and «Повторить»', async () => {
    await mount({ ...base, error: 'failed' });
    expect(document.querySelector('[data-testid=stream-quality-mode-error]')?.textContent).toBe('Не удалось сменить режим. Показ продолжается');
    expect(button()?.textContent).toBe('Включить экономию');

    await setMode({ ...base, error: 'diverged', actual: { captureFps: 5, maxFramerate: 15, maxBitrate: 1_400_000, frame: null } });
    expect(document.querySelector('[role=alert]')?.textContent).toContain('Сейчас: захват до 5 кадров/с · кодирование до 15 кадров/с');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    expect(button()?.textContent).toBe('Повторить');
    act(() => button()?.click());
    expect(calls).toEqual(['retry']);
  });

  it('started in «Экономия»: the mode and no action; an unsupported client: the reason and no action', async () => {
    await mount({ ...base, original: ECONOMY, current: ECONOMY });
    expect(text()).toBe('Выбранный режим: Экономия · до 5 кадров/с');
    expect(button()).toBeNull();
    await setMode({ ...base, supported: false });
    expect(button()).toBeNull();
    expect(text()).toContain('режим нельзя сменить во время показа');
  });

  it('a stream without a mode state (nothing to switch) renders nothing', async () => {
    await mount(undefined);
    expect(block()).toBeNull();
  });

  it('the 2 s stats tick and the viewers count do not render it', async () => {
    await mount(base);
    const { useVoice } = await import('../../stores/voice');
    const before = commits;
    act(() => {
      useVoice.setState({ stats: { totalOutKbps: 900, totalInKbps: 40, pair: null, micKbps: 24, watching: null } as never });
      useVoice.setState((s) => ({ myStream: s.myStream ? { ...s.myStream, viewers: 3 } : null }));
      useVoice.setState({ rttMs: 31 });
    });
    expect(commits).toBe(before);
  });
});
