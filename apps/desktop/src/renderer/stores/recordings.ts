import { create } from 'zustand';
import type { NotRecordedMap, RecordingMap } from '../lib/recording';

/**
 * Rooms being recorded now (ADR-0025), roomId → who / since — the server's state: READY /
 * WORKSPACE_CREATE `recordings[]` and ROOM_RECORDING (services/recording.ts applies them; the
 * pure transitions are lib/recording.ts). The REC indicator of any room reads it; `voice.recording`
 * mirrors the entry of my own room. `notRecorded`: rooms whose meeting autorecord is not recording
 * although it should (no free slot / gave up after failures, ADR-0181 §2), roomId → which and until (ms).
 */
interface RecordingsState {
  byRoom: RecordingMap;
  notRecorded: NotRecordedMap;
  set: (byRoom: RecordingMap) => void;
  setNotRecorded: (notRecorded: NotRecordedMap) => void;
}

export const useRecordings = create<RecordingsState>()((set) => ({
  byRoom: {},
  notRecorded: {},
  set: (byRoom) => set({ byRoom }),
  setNotRecorded: (notRecorded) => set({ notRecorded }),
}));
