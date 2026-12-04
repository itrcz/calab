import { describe, expect, it } from 'vitest';
import type { OutboundVideoLayer } from './stats';
import { MAJOR_LOG_MS, MINOR_LOG_MS } from './streamDiag';
import { SUMMARY_MAX_BYTES, SummaryGate, buildSummary, decodeSummary, encodeSummary, implIsHardware, type SummaryInput } from './streamQualityWire';

function layer(rid: string, o: Partial<OutboundVideoLayer> = {}): OutboundVideoLayer {
  return {
    rid,
    codec: 'H264',
    profile: 'High',
    encoder: 'VideoToolbox',
    powerEfficient: null,
    width: rid === 'q' ? 552 : 1104,
    height: rid === 'q' ? 360 : 720,
    fps: 15,
    kbps: rid === 'q' ? 120 : 900,
    targetKbps: rid === 'q' ? 250 : 1800,
    qualityLimitation: 'none',
    scalabilityMode: null,
    active: true,
    rttMs: 30,
    lossPct: 0,
    ...o,
  };
}

function input(o: Partial<SummaryInput> = {}): SummaryInput {
  return {
    sid: 'TR_VCabc123',
    layers: [layer('q'), layer('h')],
    pair: { localType: 'host', remoteType: 'host', protocol: 'udp', relayProtocol: null, rttMs: 25, availableOutKbps: 3200 },
    capture: { width: 1104, height: 720 },
    preset: 2,
    fpsCap: 15,
    hint: 'detail',
    sfu: ['h', 'q'],
    mismatch: false,
    ...o,
  };
}

const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

describe('buildSummary', () => {
  it('orders layers, takes the worst limitation and the encoder of the top layer', () => {
    const s = buildSummary(input({ layers: [layer('q', { qualityLimitation: 'bandwidth' }), layer('h', { qualityLimitation: 'cpu', lossPct: 4 })] }));
    expect(s.layers.map((l) => l.rid)).toEqual(['h', 'q']);
    expect(s.limitation).toBe('cpu');
    expect(s.encoder).toBe('VideoToolbox');
    expect(s.hw).toBe(true); // by name: powerEfficient not reported
    expect(s.lossPct).toBe(4);
    expect(s.uplinkKbps).toBe(3200);
  });

  it('ignores the limitation of a layer that is off and the BWE ceiling', () => {
    const s = buildSummary(input({ layers: [layer('q'), layer('h', { active: false, qualityLimitation: 'cpu' })], pair: { localType: 'host', remoteType: 'host', protocol: 'udp', relayProtocol: null, rttMs: 10, availableOutKbps: 1_000_000 } }));
    expect(s.limitation).toBe('none');
    expect(s.uplinkKbps).toBeNull();
    expect(s.layers[0]).toMatchObject({ rid: 'h', on: false });
  });
});

describe('implIsHardware', () => {
  it('knows hardware and software implementations', () => {
    expect(implIsHardware('SimulcastEncoderAdapter (VideoToolbox, VideoToolbox)')).toBe(true);
    expect(implIsHardware('ExternalDecoder (D3D11VideoDecoder)')).toBe(true);
    expect(implIsHardware('libaom')).toBe(false);
    expect(implIsHardware('OpenH264')).toBe(false);
    expect(implIsHardware('dav1d')).toBe(false);
    expect(implIsHardware('—')).toBeNull();
    expect(implIsHardware('Mystery')).toBeNull();
  });
});

describe('encode / decode', () => {
  it('round-trips a summary in a small packet', () => {
    const s = buildSummary(input());
    const b = encodeSummary(s);
    expect(b.byteLength).toBeLessThan(400);
    const d = decodeSummary(b);
    expect(d).toEqual({ ...s, layers: s.layers.map((l) => ({ ...l })) });
  });

  it('rejects oversized, non-JSON, other-version and malformed packets', () => {
    const good = JSON.parse(new TextDecoder().decode(encodeSummary(buildSummary(input())))) as Record<string, unknown>;
    expect(decodeSummary(new Uint8Array(SUMMARY_MAX_BYTES + 1))).toBeNull();
    expect(decodeSummary(new Uint8Array(0))).toBeNull();
    expect(decodeSummary(new TextEncoder().encode('{nope'))).toBeNull();
    expect(decodeSummary(new Uint8Array([0xff, 0xfe, 0x7b]))).toBeNull();
    expect(decodeSummary(bytes([1, 2]))).toBeNull();
    expect(decodeSummary(bytes({ ...good, v: 2 }))).toBeNull();
    expect(decodeSummary(bytes({ ...good, sid: '<img src=x>' }))).toBeNull();
    expect(decodeSummary(bytes({ ...good, L: [] }))).toBeNull();
    expect(decodeSummary(bytes({ ...good, L: [['z', 1, 1, 1, 1, 1, 1]] }))).toBeNull();
  });

  it('clamps numbers, caps strings, drops unknown fields', () => {
    const good = JSON.parse(new TextDecoder().decode(encodeSummary(buildSummary(input())))) as Record<string, unknown>;
    const d = decodeSummary(
      bytes({
        ...good,
        e: `<b>${'x'.repeat(200)}</b>\u0000‮`,
        c: 42,
        lim: 'evil',
        ht: 'loud',
        loss: 900,
        rtt: -5,
        up: 'fast',
        ps: 99,
        sfu: ['h', 'h', 'zz', 3],
        mm: 'yes',
        extra: 1,
        L: [['h', 1, 1e9, -3, Infinity, 5e12, null], ['q', 0, 640, 360, 15, 100, 250], ['f', 1, 1, 1, 1, 1, 1], ['q', 1, 1, 1, 1, 1, 1]],
      }),
    );
    expect(d).not.toBeNull();
    if (!d) return;
    expect(d.encoder.length).toBeLessThanOrEqual(64);
    expect(d.encoder).not.toMatch(/[^\x20-\x7e]/);
    expect(d.codec).toBe('—');
    expect(d.limitation).toBe('none');
    expect(d.hint).toBeNull();
    expect(d.lossPct).toBe(100);
    expect(d.rttMs).toBe(0);
    expect(d.uplinkKbps).toBeNull();
    expect(d.preset).toBe(4);
    expect(d.sfu).toEqual(['h']);
    expect(d.mismatch).toBe(false);
    expect(d.layers).toHaveLength(3);
    const h = d.layers.find((l) => l.rid === 'h');
    expect(h).toEqual({ rid: 'h', on: true, width: 16_384, height: 0, fps: null, kbps: 1_000_000, targetKbps: null });
    expect(Object.keys(d)).not.toContain('extra');
  });
});

describe('SummaryGate', () => {
  it('sends the first summary, then major changes at once and minor ones rarely', () => {
    const g = new SummaryGate();
    const s = buildSummary(input());
    expect(g.pass(s, 0)).toBe(true);
    expect(g.pass(s, 2000)).toBe(false);
    // fps 15 → 14 and a slightly different bitrate: same buckets.
    expect(g.pass(buildSummary(input({ layers: [layer('q'), layer('h', { fps: 14, kbps: 950 })] })), 4000)).toBe(false);
    // cpu limitation: major, but within MAJOR_LOG_MS of the last send.
    const cpu = buildSummary(input({ layers: [layer('q'), layer('h', { qualityLimitation: 'cpu' })] }));
    expect(g.pass(cpu, 4000)).toBe(false);
    expect(g.pass(cpu, MAJOR_LOG_MS)).toBe(true);
    // A minor change (bitrate ×3) waits for MINOR_LOG_MS.
    const fast = buildSummary(input({ layers: [layer('q'), layer('h', { qualityLimitation: 'cpu', kbps: 2700 })] }));
    expect(g.pass(fast, MAJOR_LOG_MS + 12_000)).toBe(false);
    expect(g.pass(fast, MAJOR_LOG_MS + MINOR_LOG_MS)).toBe(true);
  });
});
