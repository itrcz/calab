import { describe, expect, it, vi } from 'vitest';
import { RemoteTrackPublication, RemoteVideoTrack, Track, VideoQuality } from 'livekit-client';
import { TrackInfo, TrackType, VideoQuality as LayerQuality, type UpdateTrackSettings } from '@livekit/protocol';
import { PREVIEW_REQUEST, requestShareLayer } from './shareLayer';
import { pipSize } from '../../features/voice/streamFormat';

/** A real livekit publication of a two-layer share; `element` = what adaptive stream reports for the <video>. */
function share() {
  const info = new TrackInfo({
    sid: 'TR_b',
    name: 'screen',
    type: TrackType.VIDEO,
    width: 1860,
    height: 1080,
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the field livekit-client itself reads (layerDimensionsFor)
    layers: [
      { quality: LayerQuality.LOW, width: 620, height: 360 },
      { quality: LayerQuality.MEDIUM, width: 1860, height: 1080 },
    ],
  });
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment, @typescript-eslint/no-unsafe-enum-assignment -- it is a TrackInfo; a cast is flagged as unnecessary
  const pub = new RemoteTrackPublication(Track.Kind.Video, info, true);
  const media = { id: 'm', kind: 'video', enabled: true, readyState: 'live', addEventListener: vi.fn(), removeEventListener: vi.fn(), getConstraints: () => ({}) } as unknown as MediaStreamTrack;
  pub.track = new RemoteVideoTrack(media, 'TR_b', {} as RTCRtpReceiver, {});
  let sent: UpdateTrackSettings | undefined;
  pub.on('updateSettings' as never, ((s: UpdateTrackSettings) => (sent = s)) as never);
  const internals = pub as unknown as { handleVideoDimensionsChange: (d: { width: number; height: number }) => void };
  return {
    pub,
    element: (width: number, height: number) => internals.handleVideoDimensionsChange({ width, height }),
    asked: () => (sent?.width ? `${sent.width}x${sent.height}` : `quality ${sent?.quality}`),
  };
}

describe('requestShareLayer (CBF-339)', () => {
  it('livekit: a HIGH request on a q + h share ignores the element size, so a preview must not make one', () => {
    const s = share();
    s.pub.setVideoQuality(VideoQuality.HIGH);
    s.element(160, 90);
    expect(s.asked()).toBe(`quality ${VideoQuality.HIGH}`);
  });

  it('a preview asks for its own size, also before the element is measured', () => {
    const s = share();
    requestShareLayer(s.pub, 'preview', 'auto');
    expect(s.asked()).toBe('320x180');
    s.element(160, 90);
    expect(s.asked()).toBe('160x90');
  });

  it('large → preview → large: the full layer, the small one, the full one, whatever the window size', () => {
    const s = share();
    s.element(480, 270);
    requestShareLayer(s.pub, 'large', 'auto');
    expect(s.asked()).toBe(`quality ${VideoQuality.HIGH}`);
    requestShareLayer(s.pub, 'preview', 'auto');
    expect(s.asked()).toBe('320x180');
    requestShareLayer(s.pub, 'large', 'auto');
    expect(s.asked()).toBe(`quality ${VideoQuality.HIGH}`);
  });

  it('the viewer’s own choice holds on the large view and survives a preview', () => {
    const s = share();
    s.element(1120, 650);
    requestShareLayer(s.pub, 'large', 'low');
    expect(s.asked()).toBe(`quality ${VideoQuality.LOW}`);
    requestShareLayer(s.pub, 'preview', 'low');
    expect(s.asked()).toBe('320x180');
    requestShareLayer(s.pub, 'large', 'low');
    expect(s.asked()).toBe(`quality ${VideoQuality.LOW}`);
  });

  it('covers the largest PiP', () => {
    const { w, h } = pipSize(true, 10_000, 0);
    expect(PREVIEW_REQUEST).toEqual({ width: w, height: h });
  });
});
