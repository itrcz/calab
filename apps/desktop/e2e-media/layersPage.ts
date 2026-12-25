/** Browser side of layers.spec.ts: a presenter through the app's `startScreenShare`, or a viewer with a stage and previews. */
import { Room, RoomEvent, Track, type RemoteTrackPublication, type RemoteVideoTrack } from 'livekit-client';
import { ScreenSharePreset } from '@calaba/protocol';
import { startScreenShare, type ScreenCodec } from '../src/renderer/lib/media/screenShare';
import { requestShareLayer } from '../src/renderer/lib/media/shareLayer';

export interface ShareSample {
  /** Element sizes of this share on the viewer's page. */
  els: string[];
  /** The last `UpdateTrackSettings` sent to the SFU. */
  asked: string;
  layers: string[];
  codec: string;
  width: number;
  height: number;
  frames: number;
  bytes: number;
  at: number;
}

let room: Room;
const asked = new Map<string, string>();

async function publish(url: string, token: string, codec: ScreenCodec): Promise<void> {
  room = new Room({ dynacast: true });
  await room.connect(url, token, { autoSubscribe: false });
  const canvas = document.createElement('canvas');
  canvas.width = 1860;
  canvas.height = 1080;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('no 2d context');
  let n = 0;
  const draw = (): void => {
    n++;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 1860, 1080);
    g.fillStyle = '#111111';
    g.font = '20px monospace';
    // A table scrolled fast: new rows every frame, so the bitrate shows which layer is sent.
    for (let i = 0; i < 46; i++) {
      const row = i + n * 5;
      g.fillText(Array.from({ length: 14 }, (_, c) => String(((row * 7919 + c * 104729) % 999983) * 7).padStart(9)).join(' '), 20, i * 24);
    }
  };
  draw();
  setInterval(draw, 66);
  await startScreenShare(
    room.localParticipant,
    { source: { id: 'canvas', name: 'canvas' }, preset: ScreenSharePreset.H1080, contentHint: 'detail', systemAudio: false, codec, fps: 15 },
    () => undefined,
    { stream: canvas.captureStream(15), audioProblem: null },
  );
}

const share = (identity: string): RemoteTrackPublication | undefined => room.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);

async function view(url: string, token: string): Promise<void> {
  room = new Room({ adaptiveStream: true, dynacast: true });
  room.on(RoomEvent.TrackSubscribed, () => {
    render();
  });
  await room.connect(url, token, { autoSubscribe: false });
}

let layout: { large: string[]; previews: string[]; fixed: boolean } = { large: [], previews: [], fixed: true };
const bound = new Map<HTMLVideoElement, RemoteVideoTrack>();

/** What `applyWatching` and StreamArea do: subscriptions, the layer request, one <video> per tile. */
function render(): void {
  for (const [el, track] of bound) {
    track.detach(el);
    el.remove();
  }
  bound.clear();
  for (const [identity] of room.remoteParticipants) {
    const pub = share(identity);
    if (!pub) continue;
    const large = layout.large.includes(identity);
    const on = large || layout.previews.includes(identity);
    if (pub.isDesired !== on) pub.setSubscribed(on);
    if (!asked.has(pub.trackSid)) {
      asked.set(pub.trackSid, '-');
      pub.on('updateSettings' as never, ((s: { disabled: boolean; width: number; height: number; quality: number }) => {
        asked.set(pub.trackSid, s.disabled ? 'disabled' : s.width ? `${s.width}x${s.height}` : `quality ${['LOW', 'MEDIUM', 'HIGH'][s.quality]}`);
      }) as never);
    }
    const track = pub.track as RemoteVideoTrack | undefined;
    if (!on || !track) continue;
    // Not fixed: every share asks for HIGH, as before CBF-339's fix.
    requestShareLayer(pub, large || !layout.fixed ? 'large' : 'preview', 'auto');
    const sizes = [...(large ? [layout.large.length > 1 ? [560, 325] : [1120, 650]] : []), ...(layout.previews.includes(identity) ? [[160, 90]] : [])];
    for (const [w, h] of sizes) {
      const el = document.createElement('video');
      el.muted = el.autoplay = el.playsInline = true;
      el.style.cssText = `width:${w}px;height:${h}px;float:left`;
      document.body.append(el);
      track.attach(el);
      bound.set(el, track);
    }
  }
}

function setLayout(next: typeof layout): void {
  layout = next;
  render();
}

async function sample(): Promise<Record<string, ShareSample>> {
  const out: Record<string, ShareSample> = {};
  for (const [identity] of room.remoteParticipants) {
    const pub = share(identity);
    if (!pub) continue;
    const track = pub.track as RemoteVideoTrack | undefined;
    const s: ShareSample = {
      els: [...bound].filter(([, t]) => t === track).map(([el]) => `${el.clientWidth}x${el.clientHeight}`),
      asked: asked.get(pub.trackSid) ?? '-',
      layers: (pub.trackInfo?.codecs[0]?.layers ?? []).map((l) => `${['LOW', 'MEDIUM', 'HIGH'][l.quality]} ${l.width}x${l.height}`),
      codec: '', width: 0, height: 0, frames: 0, bytes: 0, at: performance.now(),
    };
    const report = await track?.receiver?.getStats();
    report?.forEach((r: Record<string, unknown>) => {
      if (r['type'] === 'codec') s.codec = String(r['mimeType']);
      if (r['type'] !== 'inbound-rtp') return;
      s.width = Number(r['frameWidth'] ?? 0);
      s.height = Number(r['frameHeight'] ?? 0);
      s.frames = Number(r['framesDecoded'] ?? 0);
      s.bytes = Number(r['bytesReceived'] ?? 0);
    });
    out[identity] = s;
  }
  return out;
}

export const api = { publish, view, setLayout, sample };
(window as unknown as { __layers: typeof api }).__layers = api;
