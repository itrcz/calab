import { describe, expect, it } from 'vitest';
import { RateTracker, inboundVideo, outboundVideo } from './stats';

type Entry = Record<string, unknown> & { id: string; type: string; timestamp: number };

function report(entries: Entry[]): RTCStatsReport {
  return new Map(entries.map((e) => [e.id, e])) as unknown as RTCStatsReport;
}

const codec: Entry = { id: 'C1', type: 'codec', timestamp: 0, mimeType: 'video/AV1' };

describe('inboundVideo', () => {
  it('reads the quality panel counters (CBF-257)', () => {
    const r = report([
      codec,
      {
        id: 'IV1',
        type: 'inbound-rtp',
        kind: 'video',
        timestamp: 2000,
        codecId: 'C1',
        bytesReceived: 250_000,
        decoderImplementation: 'VideoToolbox',
        powerEfficientDecoder: true,
        frameWidth: 1104,
        frameHeight: 720,
        framesPerSecond: 15,
        packetsLost: 3,
        packetsReceived: 997,
        framesReceived: 300,
        framesDecoded: 298,
        framesDropped: 2,
        freezeCount: 1,
        totalFreezesDuration: 0.4,
        totalDecodeTime: 1.5,
        pliCount: 2,
        nackCount: 9,
        jitter: 0.012,
      },
    ]);
    const v = inboundVideo(r, new RateTracker(), 'k');
    expect(v).toMatchObject({
      codec: 'AV1',
      decoder: 'VideoToolbox',
      powerEfficient: true,
      width: 1104,
      height: 720,
      packetsLost: 3,
      packetsReceived: 997,
      framesReceived: 300,
      framesDecoded: 298,
      framesDropped: 2,
      freezeCount: 1,
      freezesSec: 0.4,
      decodeSec: 1.5,
      pliCount: 2,
      nackCount: 9,
    });
    expect(v?.jitterMs).toBeCloseTo(12);
  });

  it('leaves unreported counters null (Safari / Firefox)', () => {
    const r = report([codec, { id: 'IV1', type: 'inbound-rtp', kind: 'video', timestamp: 0, codecId: 'C1', freezeCount: 'x' }]);
    const v = inboundVideo(r, new RateTracker(), 'k');
    expect(v?.freezeCount).toBeNull();
    expect(v?.decodeSec).toBeNull();
    expect(v?.framesDecoded).toBeNull();
  });
});

describe('outboundVideo', () => {
  it('takes the layer loss from the SFU receiver report', () => {
    const r = report([
      codec,
      { id: 'OV1', type: 'outbound-rtp', kind: 'video', timestamp: 0, codecId: 'C1', rid: 'h', frameWidth: 1920, frameHeight: 1080, bytesSent: 0 },
      { id: 'RI1', type: 'remote-inbound-rtp', kind: 'video', timestamp: 0, localId: 'OV1', fractionLost: 0.05, roundTripTime: 0.04 },
      { id: 'OV2', type: 'outbound-rtp', kind: 'video', timestamp: 0, codecId: 'C1', rid: 'q', frameWidth: 640, frameHeight: 360, bytesSent: 0 },
    ]);
    const [h, q] = outboundVideo(r, new RateTracker(), 'k');
    expect(h?.lossPct).toBeCloseTo(5);
    expect(h?.rttMs).toBeCloseTo(40);
    expect(q?.lossPct).toBeNull();
  });
});
