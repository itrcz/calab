/**
 * Audio into a wiki page (CBF-301, voice-first: a voice note or an uploaded file). «/Аудио» opens
 * a two-row chooser — record from the mic (the chat's recorder: services/voiceRecorder, Ogg/Opus
 * with a live timer and waveform) or pick a file (also paste / drop, audio types only). Both go
 * through the page's own uploader into `wiki_page_files` and insert an `audio` node (schema:
 * @calaba/wiki-doc) holding the file id — never bytes or URLs.
 *
 * While recording / uploading, a placeholder is a widget decoration, local to this screen like the
 * image one (upload.ts): a co-author must not see a half-made node, and closing the page must not
 * leave one behind.
 */
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { FileMusic, Mic } from 'lucide-react';
import { finishVoice, startVoice, useVoiceRec, voiceSupported } from '../../../services/voiceRecorder';
import { formatRecording, voiceFileName, type VoiceMeta } from '../../../lib/voiceNote';
import { t } from '../../../i18n';
import { useSession } from '../../../stores/session';
import { toast } from '../../../stores/toasts';
import type { BlockDef } from './blocks';
import type { EditorEnv } from './env';

const audioKey = new PluginKey<DecorationSet>('wikiAudio');

type AudioMeta = { add: { id: object; pos: number; card: () => HTMLElement } } | { remove: { id: object } };

/** The live recording cards' settle (stop / cancel), by placeholder id — the recorder's cap uses it. */
const settleFns = new Map<object, (send: boolean) => void>();

/** Live bars in the recording card (the chat strip's meter, scaled down). */
const LIVE_BARS = 32;
/** Waveform bars the node keeps (the upload's voice meta cap). */
const NODE_BARS = 100;
/** Visual tests: a fixed «speech» pattern instead of the fake mic's beeps (like the chat strip). */
const TEST_LEVELS = Array.from({ length: LIVE_BARS }, (_, i) => 0.15 + 0.8 * Math.abs(Math.sin(i * 0.55) * Math.sin(i * 0.23 + 0.4)));

declare global {
  interface Window {
    /** Visual tests only: the recording time shown, ms (the page clock is frozen). */
    __calabaVoiceElapsedMs?: number;
  }
}

const el = (cls: string, tag = 'div'): HTMLElement => {
  const n = document.createElement(tag);
  n.className = cls;
  return n;
};

const SVG = 'http://www.w3.org/2000/svg';
/** lucide «x», inline for the light-DOM card (no React root per placeholder). */
function xGlyph(): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  for (const d of ['M18 6 6 18', 'm6 6 12 12']) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/**
 * The recording card: ● timer, live bars, «Готово» (stop → upload → node) and «Отмена» (Esc too).
 * Light DOM: the store is read by subscription, the nodes are mutated in place; when the note is
 * done the same widget becomes the upload card (spinner + label).
 */
function recordingCard(env: EditorEnv, view: EditorView, id: object): HTMLElement {
  const root = el('wiki-audio-rec');
  root.setAttribute('role', 'status');
  root.setAttribute('aria-label', t('wiki.audio.recording'));
  root.dataset['testid'] = 'wiki-audio-recording';
  const dot = el('rec-dot wiki-audio-rec-dot', 'span');
  const timer = el('wiki-audio-rec-time tabular-nums', 'span');
  timer.dataset['testid'] = 'wiki-audio-timer';
  const bars = el('wiki-audio-rec-bars');
  bars.setAttribute('aria-hidden', 'true');
  const barEls = Array.from({ length: LIVE_BARS }, () => {
    const b = el('wiki-audio-rec-bar', 'span');
    bars.append(b);
    return b;
  });
  const stop = el('wiki-audio-rec-stop', 'button') as HTMLButtonElement;
  stop.type = 'button';
  stop.textContent = t('wiki.audio.done');
  stop.dataset['testid'] = 'wiki-audio-done';
  const cancel = el('wiki-audio-rec-cancel', 'button') as HTMLButtonElement;
  cancel.type = 'button';
  cancel.setAttribute('aria-label', t('common.cancel'));
  cancel.dataset['testid'] = 'wiki-audio-cancel';
  cancel.append(xGlyph());
  root.append(dot, timer, bars, stop, cancel);

  let done = false;
  const visualTest = useSession.getState().appInfo?.visualTest === true;
  const paint = (): void => {
    const s = useVoiceRec.getState();
    // Visual tests: the page clock is frozen — the time comes from the test hook (like the chat strip).
    const elapsed = visualTest ? (window.__calabaVoiceElapsedMs ?? 0) : s.startedAt ? Math.max(0, Date.now() - s.startedAt) : 0;
    timer.textContent = formatRecording(elapsed);
    const recent = visualTest ? TEST_LEVELS : s.recent.slice(-LIVE_BARS);
    barEls.forEach((b, i) => {
      const v = recent[i - (LIVE_BARS - recent.length)] ?? 0;
      b.style.height = String(Math.max(2, Math.round(v * 24)));
    });
  };
  const unsubscribe = useVoiceRec.subscribe(paint);
  paint();

  /** Recording is over: stop the DOM churn, show the upload state, send the note up. */
  const settle = (send: boolean): void => {
    if (done) return;
    done = true;
    settleFns.delete(id);
    unsubscribe();
    window.removeEventListener('keydown', onEsc, true);
    if (!send) {
      void finishVoice(false);
      remove();
      return;
    }
    root.replaceChildren();
    root.classList.add('wiki-audio-uploading');
    root.dataset['testid'] = 'wiki-audio-uploading';
    root.append(el('spinner', 'span'));
    root.append(Object.assign(el('wiki-audio-rec-label', 'span'), { textContent: t('wiki.audio.uploading') }));
    void finishVoice(true).then((note) => {
      if (view.isDestroyed) return;
      if (!note) {
        remove();
        toast.info(t('wiki.audio.tooShort'));
        return;
      }
      const file = new File([note.blob], voiceFileName(new Date()), { type: note.blob.type });
      uploadAndInsert(view, env, id, file, { durationMs: note.durationMs, waveform: note.waveform });
    });
  };
  settleFns.set(id, settle);
  const remove = (): void => {
    if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(audioKey, { remove: { id } } satisfies AudioMeta));
  };
  const onEsc = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    settle(false);
  };
  stop.addEventListener('click', () => settle(true));
  cancel.addEventListener('click', () => settle(false));
  window.addEventListener('keydown', onEsc, true);
  return root;
}

/** The upload card for a picked / pasted / dropped file: spinner + its name while it goes up. */
function uploadingCard(name: string): HTMLElement {
  const root = el('wiki-audio-rec wiki-audio-uploading');
  root.setAttribute('role', 'status');
  root.setAttribute('aria-label', t('wiki.audio.uploading'));
  root.dataset['testid'] = 'wiki-audio-uploading';
  root.append(el('spinner', 'span'));
  root.append(Object.assign(el('wiki-audio-rec-label', 'span'), { textContent: name }));
  return root;
}

/** The placeholder decorations of audio insertions (recording / uploading), local to this screen. */
export function audioPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: audioKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        let next = set.map(tr.mapping, tr.doc);
        const meta = tr.getMeta(audioKey) as AudioMeta | undefined;
        if (meta && 'add' in meta) {
          const { id, pos, card } = meta.add;
          next = next.add(tr.doc, [Decoration.widget(pos, card, { id, side: -1 })]);
        } else if (meta && 'remove' in meta) {
          next = next.remove(next.find(undefined, undefined, (spec) => (spec as { id?: object }).id === meta.remove.id));
        }
        return next;
      },
    },
    props: {
      decorations: (state) => audioKey.getState(state),
    },
  });
}

function findPlaceholder(view: EditorView, id: object): number | null {
  const found = audioKey.getState(view.state)?.find(undefined, undefined, (spec) => (spec as { id?: object }).id === id);
  return found?.[0]?.from ?? null;
}

/** Uploads the note / file and inserts the audio node at the (mapped) placeholder position. */
function uploadAndInsert(view: EditorView, env: EditorEnv, id: object, file: File, voice: VoiceMeta | null): void {
  const upload = env.uploadAudio;
  if (!upload) return;
  upload(file, voice).then(
    (up) => {
      if (view.isDestroyed) return;
      const at = findPlaceholder(view, id);
      const tr = view.state.tr.setMeta(audioKey, { remove: { id } } satisfies AudioMeta);
      const type = view.state.schema.nodes['audio'];
      if (at !== null && type) {
        tr.replaceRangeWith(
          at,
          at,
          type.create({
            fileId: up.fileId,
            // A recorded note has no name (the pill shows the wave); a file keeps its name.
            title: voice ? '' : file.name.replace(/\.[A-Za-z0-9]{1,5}$/, '').slice(0, 300),
            ...(voice ? { durationMs: voice.durationMs, waveform: waveB64(voice.waveform) } : {}),
          }),
        );
      }
      view.dispatch(tr);
    },
    () => {
      if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(audioKey, { remove: { id } } satisfies AudioMeta));
      env.onError(t('wiki.audio.failed'));
    },
  );
}

/** The recorder's waveform bytes as the node attr (base64url, the upload query's encoding). */
function waveB64(waveform: Uint8Array): string {
  let s = '';
  for (const b of waveform.subarray(0, NODE_BARS)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Starts recording at the selection: the card appears there, the finished note lands in its place. */
export function startAudioRecording(view: EditorView, env: EditorEnv): void {
  if (!env.uploadAudio) return;
  if (!voiceSupported()) {
    env.onError(t('wiki.audio.unsupported'));
    return;
  }
  if (useVoiceRec.getState().phase !== 'idle') {
    toast.info(t('wiki.audio.busy'));
    return;
  }
  const id = {};
  const pos = view.state.selection.from;
  view.dispatch(view.state.tr.setMeta(audioKey, { add: { id, pos, card: () => recordingCard(env, view, id) } } satisfies AudioMeta));
  // The 5 min / size cap stops and sends the note by itself (like the chat composer).
  void startVoice(() => settleFns.get(id)?.(true)).then((ok) => {
    if (!ok) view.dispatch(view.state.tr.setMeta(audioKey, { remove: { id } } satisfies AudioMeta));
  });
}

/** «Загрузить файл»: the system picker, audio only, each file uploads at the selection. */
export function pickAudioFile(view: EditorView, env: EditorEnv): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'audio/*';
  input.multiple = true;
  input.addEventListener('change', () => {
    const pos = view.state.selection.from;
    for (const f of Array.from(input.files ?? []).filter(isAudioFile)) startAudioUpload(view, env, f, pos);
  });
  input.click();
}

/** An audio file by MIME or extension (the chat's media set). */
export const isAudioFile = (f: File): boolean => f.type.startsWith('audio/') || /\.(mp3|ogg|oga|opus|m4a|wav|flac|aac|weba)$/i.test(f.name);

/** Uploads a picked / pasted / dropped audio file behind the placeholder card. */
export function startAudioUpload(view: EditorView, env: EditorEnv, file: File, pos: number): void {
  if (!env.uploadAudio) return;
  const id = {};
  view.dispatch(view.state.tr.setMeta(audioKey, { add: { id, pos, card: () => uploadingCard(file.name) } } satisfies AudioMeta));
  uploadAndInsert(view, env, id, file, null);
}

/**
 * The two rows the «/Аудио» chooser shows, rendered by <SuggestionMenu> like block rows: record
 * (the mic — voice first) or upload a file.
 */
export function audioChooserItems(view: EditorView, env: EditorEnv): BlockDef[] {
  const row = (label: 'wiki.audio.record' | 'wiki.audio.upload', icon: typeof Mic, run: () => void): BlockDef => ({
    id: 'audio',
    label,
    keys: '',
    turnInto: false,
    icon,
    run: (c) => {
      run();
      return c;
    },
  });
  return [row('wiki.audio.record', Mic, () => startAudioRecording(view, env)), row('wiki.audio.upload', FileMusic, () => pickAudioFile(view, env))];
}

/**
 * Opens the chooser where the caret is. Deferred a tick: the `/` suggestion closes its own popover
 * (onExit nulls the store) only after the command's transaction, which would clear ours. The
 * chooser is not a suggestion, so its keys (↑/↓, Enter, Esc) are routed here while it is open.
 */
export function openAudioChooser(editor: Editor, env: EditorEnv): void {
  window.setTimeout(() => {
    if (editor.isDestroyed) return;
    const r = editor.view.coordsAtPos(editor.state.selection.from);
    env.menu.set({
      kind: 'audio',
      items: audioChooserItems(editor.view, env),
      index: 0,
      rect: { left: r.left, top: r.top, bottom: r.bottom },
      pick: (b) => {
        env.menu.set(null);
        (b as BlockDef).run(editor.chain().focus()).run();
      },
    });
    const onKey = (e: KeyboardEvent): void => {
      const st = env.menu.get();
      if (st?.kind !== 'audio') {
        window.removeEventListener('keydown', onKey, true);
        return;
      }
      if (env.menu.key(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
  }, 0);
}
