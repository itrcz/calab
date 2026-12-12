#!/usr/bin/env node
// CBF-283 experiment: SFU bandwidth estimation on a static screen share (ADR-0187).
//
// Scenario mirroring the incident: a presenter publishes a detail-hinted screen share
// (VP8 rid-simulcast q 640x360 + h 1280x720 - Playwright's Chromium has no H.264, and the
// SFU estimation is codec-agnostic), a viewer with a good channel watches the top layer via
// adaptive stream. Phases: prime (slow changes, layer ramps up) -> pause (static screen with
// a tiny corner redraw every 5 s, like a clock) -> motion (scrolling text at ~30 redraws/s).
// The viewer's inbound getStats is sampled every 2 s (frame size, fps, bytes, loss); the
// LiveKit log is saved alongside. With --collapse BPS the viewer additionally injects
// livekit's simulateScenario "subscriber-bandwidth" for the pause window (released
// --release-after S seconds into motion) to force the allocator into the collapsed-estimate
// state of the incident.
//
// Known limitation: the actual REMB decay of the incident could not be reproduced locally
// (recent headless Chromium on loopback does not decay REMB, and the synthetic capacity
// override does not hold while expected usage is ~0) - see ADR-0187 "Проверка".
//
// Runs its own throwaway LiveKit + Valkey in Docker on ports 17880/17881/17882/udp so the
// shared calaba-dev stack is never touched. Two headless Chromium pages (publisher + viewer)
// driven by Playwright; the publisher draws on a canvas and pushes frames manually
// (captureStream(0) + requestFrame), which gives exact control over "static screen".
// If `--capture display` is passed, getDisplayMedia with
// --auto-select-desktop-capture-source is attempted instead (falls back to canvas).
// Chromium is launched with --mute-audio (and never publishes sound), per repo policy.
//
// Usage (all phases through the `slot` queue, see CLAUDE.md):
//   node tools/stream-bwe-exp.mjs setup --config baseline   # REMB estimation (livekit defaults)
//   node tools/stream-bwe-exp.mjs setup --config fixed      # congestion_control.use_send_side_bwe
//   node tools/stream-bwe-exp.mjs run [--label NAME] [--prime 25] [--pause 60] [--motion 60]
//       [--collapse 5000] [--release-after 15] [--capture canvas|display]
//   node tools/stream-bwe-exp.mjs teardown                  # CBF283_LOGLEVEL=debug for verbose SFU
//
// Results (JSON + LiveKit log) land in /tmp/cbf283-exp/ (CBF283_OUT overrides). Node >= 20.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LK_CLIENT = path.join(HERE, '..', 'node_modules', 'livekit-client', 'dist', 'livekit-client.esm.mjs');
const OUT_DIR = process.env.CBF283_OUT ?? '/tmp/cbf283-exp';
const SIGNAL_PORT = 17880;
const RTC_TCP = 17881;
const RTC_UDP = 17882;
const HTTP_PAGE_PORT = 17890;
const NET = 'calaba-bwe-net';
const VALKEY = 'calaba-bwe-valkey';
const LK = 'calaba-bwe-lk';
const LK_IMAGE = 'livekit/livekit-server:v1.13';
const VALKEY_IMAGE = 'valkey/valkey:9-alpine';

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.ok) {
    throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  }
  return r;
}

function livekitConfig(mode) {
  const logLevel = process.env.CBF283_LOGLEVEL ?? 'info';
  const cc =
    mode === 'fixed'
      ? `  congestion_control:
    enabled: true
    use_send_side_bwe: true
`
      : `  # baseline: no congestion_control section -> REMB-based estimation (livekit defaults)
`;
  return `port: ${SIGNAL_PORT}
bind_addresses:
  - "0.0.0.0"
rtc:
  tcp_port: ${RTC_TCP}
  udp_port: ${RTC_UDP}
  node_ip: 127.0.0.1
  use_external_ip: false
${cc}keys:
  devkey: secret
redis:
  address: ${VALKEY}:6379
room:
  auto_create: true
  empty_timeout: 300
logging:
  level: ${logLevel}
`;
}

function setup(mode) {
  mkdirSync(OUT_DIR, { recursive: true });
  sh('docker', ['network', 'inspect', NET], { ok: true });
  sh('docker', ['network', 'create', NET], { ok: true });
  const v = sh('docker', ['ps', '-a', '--filter', `name=^${VALKEY}$`, '--format', '{{.Names}}']);
  if (!v.stdout.trim()) {
    sh('docker', ['run', '-d', '--rm', '--name', VALKEY, '--network', NET, VALKEY_IMAGE]);
  }
  sh('docker', ['rm', '-f', LK], { ok: true });
  const cfgPath = path.join(OUT_DIR, `livekit-${mode}.yaml`);
  // config content is read at container start: rewrite + restart picks up env at setup time
  writeFileSync(cfgPath, livekitConfig(mode));
  sh('docker', [
    'run', '-d', '--rm', '--name', LK, '--network', NET,
    '-p', `127.0.0.1:${SIGNAL_PORT}:${SIGNAL_PORT}`,
    '-p', `127.0.0.1:${RTC_TCP}:${RTC_TCP}`,
    '-p', `${RTC_UDP}:${RTC_UDP}/udp`,
    '-v', `${cfgPath}:/etc/livekit.yaml:ro`,
    LK_IMAGE, '--config', '/etc/livekit.yaml',
  ]);
  // wait for the signal endpoint
  const t0 = Date.now();
  for (;;) {
    const probe = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${SIGNAL_PORT}/`], { encoding: 'utf8' });
    if (probe.stdout === '404' || probe.stdout === '200') break;
    if (Date.now() - t0 > 90_000) throw new Error('livekit did not come up');
    spawnSync('sleep', ['1']);
  }
  console.log(`livekit (${mode}) up on ${SIGNAL_PORT}/${RTC_UDP}`);
}

function teardown() {
  sh('docker', ['rm', '-f', LK], { ok: true });
  sh('docker', ['rm', '-f', VALKEY], { ok: true });
  sh('docker', ['network', 'rm', NET], { ok: true });
  console.log('torn down');
}

// --- tokens -----------------------------------------------------------------

function b64u(s) { return Buffer.from(s).toString('base64url'); }
function mint(identity, room) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: 'devkey', sub: identity, iat: now, exp: now + 3600, video: { room, roomJoin: true } }));
  const sig = crypto.createHmac('sha256', 'secret').update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

// --- page -------------------------------------------------------------------

const PAGE_SRC = `<!doctype html><meta charset=utf-8>
<body style="margin:0">
<video id=v autoplay playsinline muted style="width:1600px;height:900px;display:block;background:#222"></video>
<script type="module">
import * as lk from '/lk.mjs';

const q = new URLSearchParams(location.search);
const role = q.get('role');
const roomName = q.get('room');
const exp = { role, samples: [], phases: [], state: 'boot', mode: '', trackW: 0, trackH: 0 };
window.__exp = exp;

// keep every RTCPeerConnection the SDK creates so we can read getStats() ourselves
const pcs = [];
const OPC = window.RTPeerConnection ?? window.RTCPeerConnection;
window.RTCPeerConnection = class extends OPC { constructor(...a) { super(...a); pcs.push(this); } };

const room = new lk.Room({ adaptiveStream: true, dynacast: false });
window.__bw = async (v) => { await room.simulateScenario('subscriber-bandwidth', v); };
room.on(lk.RoomEvent.ConnectionFailed, (e) => console.log('[conn failed]', String(e)));
room.on(lk.RoomEvent.Disconnected, (r) => console.log('[disconnected]', String(r)));
room.on(lk.RoomEvent.MediaDevicesError, (e) => console.log('[media error]', String(e)));
exp.state = 'connecting';
try {
  await room.connect(q.get('url'), q.get('token'));
} catch (e) {
  exp.connectError = String(e && e.message || e);
  console.log('[connect throw]', exp.connectError);
  throw e;
}
exp.state = 'connected';

const W = 1280, H = 720;
const canvas = document.createElement('canvas');
canvas.width = W; canvas.height = H;
const ctx = canvas.getContext('2d', { alpha: false });
let frameNo = 0;

function drawClock() { // tiny corner change, like a clock/cursor on an otherwise static screen
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#111'; ctx.font = '16px monospace';
  ctx.fillText('static ' + new Date().toISOString().slice(11, 19), 30, 40);
  for (let row = 0; row < 42; row++) {
    ctx.fillText('line ' + row + ' the quick brown fox jumps over the lazy dog 0123456789', 30, 80 + row * 16);
  }
}

function draw() {
  // dense small text scrolling: worst case for a screen codec, easy to see in layer size
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#111';
  const y0 = 40 + (frameNo % 40);
  ctx.font = '16px monospace';
  for (let row = 0; row < 42; row++) {
    const t = \`line \${row} frame \${frameNo} the quick brown fox jumps over the lazy dog 0123456789\`;
    ctx.fillText(t, 30, y0 + row * 16);
  }
  ctx.fillRect(600, (frameNo * 7) % 600, 80, 80);
}

let track;
if (role === 'publisher' && q.get('capture') === 'display') {
  try {
    const ms = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
    track = ms.getVideoTracks()[0];
    exp.mode = 'display';
  } catch (e) { exp.displayError = String(e); }
}
if (!track) {
  draw();
  track = canvas.captureStream(0).getVideoTracks()[0]; // frames only via requestFrame()
  exp.mode = 'canvas';
}
track.contentHint = 'detail';
exp.trackW = track.getSettings().width; exp.trackH = track.getSettings().height;

function pump(n) { draw(); frameNo++; if (exp.mode === 'canvas') track.requestFrame(); }

if (role === 'publisher') {
  track.requestFrame && track.requestFrame(); // first frame out before publish
  try {
    await Promise.race([
      room.localParticipant.publishTrack(track, {
    source: 'screen_share',
    videoCodec: 'vp8', // playwright chromium has no H.264; BWE mechanics are codec-agnostic
    simulcast: true,
    screenShareEncoding: { maxBitrate: 1_500_000, maxFramerate: 15 },
    screenShareSimulcastLayers: [ // VideoPresets: bitrate/framerate live under .encoding
      { width: 640, height: 360, encoding: { maxBitrate: 350_000, maxFramerate: 5 } },
      { width: 1280, height: 720, encoding: { maxBitrate: 1_500_000, maxFramerate: 15 } },
    ],
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('publishTrack timeout 20s')), 20_000)),
    ]);
  } catch (e) {
    exp.publishError = String(e);
    console.log('[publish throw]', String((e && e.stack) || e));
    exp.state = 'publish-error';
    throw e;
  }
  exp.state = 'publishing';
  window.__phase = function (name) {
    exp.phases.push({ name, t: Date.now() });
    if (name === 'prime') { exp.motionTimer = setInterval(() => pump(), 1000); }
    if (name === 'pause') { // static screen: one tiny redraw every 5 s (a clock on screen)
      clearInterval(exp.motionTimer);
      exp.motionTimer = setInterval(() => { drawClock(); frameNo++; if (exp.mode === 'canvas') track.requestFrame(); }, 5000);
    }
    if (name === 'motion') {
      let last = 0;
      exp.motionTimer = setInterval(() => { // ~30 redraws/s
        const now = performance.now();
        if (now - last >= 33) { pump(); last = now; }
      }, 5);
    }
  };
  window.__phase('prime');
  setInterval(async () => {
    // per-ssrc outbound stats: frameWidth identifies the simulcast rid (640 = q, 1280 = h/f)
    const out = [];
    for (const pc of pcs) {
      const st = await pc.getStats();
      st.forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          out.push({ w: r.frameWidth, bytes: r.bytesSent, frames: r.framesEncoded, target: r.targetBitrate });
        }
      });
    }
    exp.out = out;
  }, 2000);
} else {
  room.on('trackSubscribed', (t) => {
    if (t.kind === 'video') {
      exp.state = 'viewing';
      t.attach(document.getElementById('v')); // via SDK: registers the element with adaptiveStream
      exp.vtrack = t; // keep reference: sampler reads currentQuality each tick
    }
  });
  exp.state = 'subscribed-wait';
  setInterval(async () => {
    const s = { t: Date.now(), w: 0, fps: 0, b: 0, lost: 0 };
    for (const pc of pcs) {
      const st = await pc.getStats();
      st.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video' && r.bytesReceived > 0) {
          s.w = Math.max(s.w, r.frameWidth || 0);
          s.fps = Math.max(s.fps, Math.round(r.framesPerSecond || 0));
          s.b += r.bytesReceived; s.lost += r.packetsLost || 0;
        }
      });
    }
    const el = document.getElementById('v');
    s.vw = el.videoWidth; s.vh = el.videoHeight;
    s.cw = el.clientWidth; s.quality = exp.vtrack ? String(exp.vtrack.currentQuality) : null;
    exp.samples.push(s);
  }, 2000);
}
</script>`;

async function runOnce(opts) {
  const { chromium } = await import('playwright');
  const roomName = `bwe_${Date.now().toString(36)}`;
  const url = `http://127.0.0.1:${SIGNAL_PORT}`;

  const server = http.createServer((req, res) => {
    if (req.url === '/lk.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(readFileSync(LK_CLIENT));
    } else if (req.url.startsWith('/page')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE_SRC);
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(HTTP_PAGE_PORT, '127.0.0.1', r));

  // mute-audio: headless browsers stay silent (repo policy); the experiment publishes no sound
  const args = ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--no-proxy-server'];
  if (opts.capture === 'display') args.push('--auto-select-desktop-capture-source=Entire screen');
  const browser = await chromium.launch({ headless: true, args });

  const ctxP = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ctxV = await browser.newContext({ viewport: { width: 1680, height: 980 } });
  const pageP = await ctxP.newPage();
  const pageV = await ctxV.newPage();
  pageP.on('console', (m) => console.log('[pub console]', m.type(), m.text().slice(0, 200)));
  pageV.on('console', (m) => { if (m.type() === 'error') console.log('[viewer console]', m.text()); });

  const common = `room=${roomName}&url=${encodeURIComponent(url)}`;
  await pageP.goto(`http://127.0.0.1:${HTTP_PAGE_PORT}/page?role=publisher&capture=${opts.capture ?? 'canvas'}&${common}&token=${encodeURIComponent(mint('pub', roomName))}`);
  await pageV.goto(`http://127.0.0.1:${HTTP_PAGE_PORT}/page?role=viewer&${common}&token=${encodeURIComponent(mint('view', roomName))}`);

  const waitState = async (page, want, ms) => {
    const t0 = Date.now();
    for (;;) {
      const st = await page.evaluate(() => window.__exp.state);
      if (st === want) return true;
      if (Date.now() - t0 > ms) return false;
      await page.waitForTimeout(500);
    }
  };
  if (!(await waitState(pageP, 'publishing', 30_000))) throw new Error('publisher never published: ' + await pageP.evaluate(() => JSON.stringify(window.__exp)));
  if (!(await waitState(pageV, 'viewing', 30_000))) throw new Error('viewer never got video: ' + await pageV.evaluate(() => JSON.stringify(window.__exp)));

  const phases = [];
  const note = (name) => phases.push({ name, t: Date.now() });
  note('prime');
  await pageP.waitForTimeout(opts.prime * 1000);
  note('pause');
  await pageP.evaluate(() => window.__phase('pause'));
  if (opts.collapseBps) {
    // simulate the collapsed channel estimate of the incident (REMB settling at ~5 kbit/s)
    await pageV.evaluate((v) => window.__bw(v), opts.collapseBps);
    phases.push({ name: 'collapse', t: Date.now() });
  }
  await pageP.waitForTimeout(opts.pause * 1000);
  note('motion');
  await pageP.evaluate(() => window.__phase('motion'));
  if (opts.collapseBps) {
    // hold the collapsed capacity through the burst so the allocator actually downgrades
    // (during a fully static screen expected usage ~ 0 and nothing gets downgraded),
    // then release: the channel is fine, recovery speed is what we measure
    await pageP.waitForTimeout(opts.releaseAfter * 1000);
    await pageV.evaluate((v) => window.__bw(v), 0);
    phases.push({ name: 'release', t: Date.now() });
  }
  await pageP.waitForTimeout(opts.motion * 1000);
  note('end');

  const pub = await pageP.evaluate(() => ({ ...window.__exp, samples: undefined }));
  const expV = await pageV.evaluate(() => ({ ...window.__exp }));
  await browser.close();
  server.close();

  // docker logs of this run window
  const log = sh('docker', ['logs', LK, '--since', Math.round((phases[0].t - 5_000) / 1000) + 's']).stdout;

  const samples = expV.samples.map((s) => ({ ...s, tRel: Math.round((s.t - phases[0].t) / 1000) }));
  const maxW = Math.max(...samples.map((s) => Math.max(s.w, s.vw || 0)), 1);
  const topW = maxW * 0.75;
  const motionT = phases.find((p) => p.name === 'motion').t;
  const pauseT = phases.find((p) => p.name === 'pause').t;
  const wAt = (s) => Math.max(s.w, s.vw || 0);
  const duringPause = samples.filter((s) => s.t >= pauseT + 5_000 && s.t <= motionT);
  const afterMotion = samples.filter((s) => s.t >= motionT);
  const topAfter = afterMotion.find((s) => wAt(s) >= topW);
  const firstDrop = duringPause.find((s) => wAt(s) < topW && s.t < motionT - 2_000);
  const summary = {
    label: opts.label, mode: pub.mode, track: `${pub.trackW}x${pub.trackH}`, maxW,
    dropDuringPause: firstDrop ? { tRel: firstDrop.tRel, w: wAt(firstDrop) } : null,
    minW: Math.min(...duringPause.map(wAt), maxW),
    recoverySec: topAfter ? +(((topAfter.t - motionT) / 1000).toFixed(1)) : null,
    maxFpsAfterMotion: Math.max(...afterMotion.map((s) => s.fps), 0),
    lostTotal: samples.at(-1)?.lost ?? 0,
    congestionLines: log.split('\n').filter((l) => /congestion|state change|bwe/i.test(l)).slice(0, 80),
  };
  const result = { phases: phases.map((p) => ({ name: p.name, tRel: Math.round((p.t - phases[0].t) / 1000) })), samples, summary, pubOut: pub.out ?? null, pubError: pub.publishError ?? null };
  mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${opts.label ?? 'run'}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(result, null, 1));
  writeFileSync(path.join(OUT_DIR, `${opts.label ?? 'run'}-livekit.log`), log);
  console.log(JSON.stringify(summary, null, 1));
  console.log('samples (tRel, w, vw, fps):');
  for (const s of samples) console.log(`  t=${String(s.tRel).padStart(3)}s w=${String(s.w).padStart(5)} vw=${String(s.vw ?? 0).padStart(5)} fps=${String(s.fps).padStart(3)} bytes=${s.b} lost=${s.lost}`);
  console.log('file:', file);
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
if (cmd === 'setup') setup(flag('config', 'baseline'));
else if (cmd === 'teardown') teardown();
else if (cmd === 'run') {
  await runOnce({
    label: flag('label', 'run'),
    prime: +flag('prime', 25),
    pause: +flag('pause', 60),
    motion: +flag('motion', 60),
    capture: flag('capture', 'canvas'),
    collapseBps: +flag('collapse', '0'),
    releaseAfter: +flag('release-after', '0'),
  });
} else {
  console.log('usage: stream-bwe-exp.mjs setup --config baseline|fixed | run [--label N] [--pause S] [--motion S] [--prime S] [--capture canvas|display] | teardown');
  process.exit(1);
}
