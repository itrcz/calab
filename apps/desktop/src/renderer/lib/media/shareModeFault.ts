import type { ParamsSender } from './screenShare';
import type { CaptureTrack } from './shareMode';

/**
 * Faults for the screenshots of the in-place mode switch (CBF-338, e2e-visual `stream-quality-mode`):
 * the states «Применяем…» and «Повторить» cannot be reached with a healthy encoder. Wired only
 * when `AppInfo.visualTest` is set (services/voice.ts), never in a real app.
 * - `hold` — the capture change does not finish until the fault is cleared;
 * - `undo-fails` — the encoder refuses the new parameters, then the capture refuses the old ones.
 */
export type ShareModeFault = 'hold' | 'undo-fails';

export function withShareModeFault(
  track: CaptureTrack,
  sender: () => ParamsSender | null,
  fault: () => ShareModeFault | undefined,
): { track: CaptureTrack; sender: () => ParamsSender | null } {
  let refused = false;
  return {
    track: {
      getConstraints: () => track.getConstraints(),
      getSettings: () => track.getSettings(),
      applyConstraints: async (c) => {
        while (fault() === 'hold') await new Promise((r) => setTimeout(r, 50));
        if (fault() !== 'undo-fails') refused = false;
        if (refused) throw new Error('visual test: the capture refuses the previous constraints');
        await track.applyConstraints(c);
      },
    },
    sender: () => {
      const s = sender();
      if (!s) return null;
      return {
        getParameters: () => s.getParameters(),
        setParameters: (p) => {
          if (fault() !== 'undo-fails') return s.setParameters(p);
          refused = true;
          return Promise.reject(new Error('visual test: the encoder refuses the parameters'));
        },
      };
    },
  };
}
