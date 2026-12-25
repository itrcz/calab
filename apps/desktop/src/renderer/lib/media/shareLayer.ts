import { VideoQuality, type RemoteTrackPublication } from 'livekit-client';
import type { StreamQuality } from '../../stores/voice';

/**
 * Which simulcast layer of a screen share this viewer asks the SFU for (docs/02 «Эффективность
 * доставки», CBF-339). Per viewer: another viewer's request only decides what is encoded.
 */

/** 'large' = the stage, a tile of the pair, the pop-out, full screen; 'preview' = the PiP and the strip. */
export type ShareView = 'large' | 'preview';

/** The largest preview, the PiP (features/voice/streamFormat.ts `pipSize`): inside the thumb layer. */
export const PREVIEW_REQUEST = { width: 320, height: 180 };

const LK_QUALITY: Record<StreamQuality, VideoQuality> = {
  auto: VideoQuality.HIGH, // no cap
  high: VideoQuality.HIGH,
  medium: VideoQuality.MEDIUM,
  low: VideoQuality.LOW,
};

/**
 * A preview needs an explicit size: adaptive stream does not narrow a HIGH request here. Our shares
 * have two layers, rids q and h, which livekit calls LOW and MEDIUM; `emitTrackUpdate` compares the
 * element with the layer of the requested quality, finds no HIGH one and sends HIGH, whatever the
 * element's size (livekit-client 2.23, re-check on upgrade). The large view relies on the same: the
 * full layer even in a small window, where text has to stay readable on Retina and zoomed in.
 * The viewer's own choice (`q`) is for the large view and comes back with it.
 */
export function requestShareLayer(pub: Pick<RemoteTrackPublication, 'setVideoQuality' | 'setVideoDimensions'>, view: ShareView, q: StreamQuality): void {
  if (view === 'preview') pub.setVideoDimensions(PREVIEW_REQUEST);
  else pub.setVideoQuality(LK_QUALITY[q]);
}
