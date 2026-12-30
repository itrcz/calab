import { create } from 'zustand';
import { platform } from '../../platform';
import { usePlayer } from '../../stores/player';
import { prefs } from '../../stores/prefs';

/**
 * Playing one remark of a conversation (ADR-0181 §5.6): GET …/remarks/{rid}/audio (Ogg/Opus)
 * through ONE `HTMLAudioElement` — never WebAudio (docs/02, echo rule 1) — on the chosen output
 * device. One remark at a time; starting one pauses the chat's player. The element exists only
 * once a remark is played (nothing runs while the section is closed).
 */

interface RemarkAudioState {
  /** The remark playing (or loading); null = none. */
  playing: string | null;
  /** The conversation of the last remark started ('' = none). */
  conversationId: string;
  /** The remark whose audio failed to load. */
  failed: string | null;
}

export const useRemarkAudio = create<RemarkAudioState>()(() => ({ playing: null, conversationId: '', failed: null }));

let el: HTMLAudioElement | null = null;
let seq = 0;
/** A remark is being loaded: the pause of the previous one is not «stopped». */
let loading = false;

function element(): HTMLAudioElement {
  if (el) return el;
  const a = new Audio();
  a.preload = 'auto';
  a.addEventListener('ended', () => useRemarkAudio.setState({ playing: null }));
  a.addEventListener('pause', () => {
    if (!a.ended && !loading) useRemarkAudio.setState({ playing: null });
  });
  a.addEventListener('error', () => {
    if (!a.getAttribute('src')) return;
    useRemarkAudio.setState((s) => ({ playing: null, failed: s.playing }));
  });
  el = a;
  return a;
}

export const remarkAudioPath = (conversationId: string, remarkId: string): string => `/api/conversations/${conversationId}/remarks/${remarkId}/audio`;

/** Play the remark, or stop it when it is the one playing. */
export function toggleRemark(conversationId: string, remarkId: string): void {
  if (useRemarkAudio.getState().playing === remarkId) {
    stopRemark();
    return;
  }
  const my = ++seq;
  const a = element();
  loading = true;
  a.pause();
  usePlayer.getState().pause();
  useRemarkAudio.setState({ playing: remarkId, conversationId, failed: null });
  platform
    .mediaUrl(remarkAudioPath(conversationId, remarkId))
    .then(async (url) => {
      if (my !== seq) return;
      const sink = prefs().outputDeviceId ?? '';
      if (typeof a.setSinkId === 'function' && a.sinkId !== sink) await a.setSinkId(sink).catch(() => undefined);
      if (my !== seq) return;
      a.src = url;
      await a.play();
      if (my !== seq) return;
      loading = false;
      useRemarkAudio.setState({ playing: remarkId });
    })
    .catch(() => {
      if (my !== seq) return;
      loading = false;
      useRemarkAudio.setState({ playing: null, failed: remarkId });
    });
}

/** Stop and drop the source (the section closed, another remark, «стоп»). */
export function stopRemark(): void {
  seq++;
  loading = false;
  if (el) {
    el.pause();
    el.removeAttribute('src');
    el.load();
  }
  useRemarkAudio.setState({ playing: null });
}
