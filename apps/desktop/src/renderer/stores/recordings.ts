import { create } from 'zustand';
import type { NoSlotMap, RecordingMap } from '../lib/recording';

/**
 * Rooms being recorded now (ADR-0025), roomId → who / since — the server's state: READY /
 * WORKSPACE_CREATE `recordings[]` and ROOM_RECORDING (services/recording.ts applies them; the
 * pure transitions are lib/recording.ts). The REC indicator of any room reads it; `voice.recording`
 * mirrors the entry of my own room. `noSlot`: rooms whose meeting autorecord could not start for
 * lack of a free slot (ADR-0181 §2), roomId → until (ms).
 */
interface RecordingsState {
  byRoom: RecordingMap;
  noSlot: NoSlotMap;
  set: (byRoom: RecordingMap) => void;
  setNoSlot: (noSlot: NoSlotMap) => void;
}

export const useRecordings = create<RecordingsState>()((set) => ({
  byRoom: {},
  noSlot: {},
  set: (byRoom) => set({ byRoom }),
  setNoSlot: (noSlot) => set({ noSlot }),
}));
