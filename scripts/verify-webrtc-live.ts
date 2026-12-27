#!/usr/bin/env bun
/**
 * Real two-peer headless Chromium WebRTC + Rich Chat verification gate.
 *
 * Prevents real-browser libwebrtc regressions (codec/simulcast incompatibilities,
 * RTCPeerConnection.addTransceiver rejections, zero-decoded-frames bugs, stale rooms)
 * that mocked unit tests cannot catch.
 *
 * Usage:
 *   bun run scripts/verify-webrtc-live.ts https://meet.example.com
 *   bun run scripts/verify-webrtc-live.ts https://meet.example.com 3   # one phase only
 */
import { spawn } from 'bun';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baseUrl = (process.argv[2] ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');

function resolveChromeBinary(): string {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'google-chrome';
}

const chromeBin = resolveChromeBinary();

interface PeerHandle {
  readonly label: string;
  readonly evalJs: <T = unknown>(expr: string) => Promise<T>;
  readonly send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly errors: string[];
  readonly producers: number;
  readonly sentActions: string[];
  readonly close: () => void;
}

async function openChromePeer(
  port: number,
  label: string,
  targetUrl = baseUrl,
): Promise<{ proc: ReturnType<typeof spawn>; dir: string; peer: PeerHandle }> {
  const dir = mkdtempSync(join(tmpdir(), `meet-e2e-${label}-`));
  const linuxSandboxFlags =
    process.platform === 'linux' || process.env.CI
      ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
      : [];
  const proc = spawn(
    [
      chromeBin,
      '--headless=new',
      ...linuxSandboxFlags,
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${dir}`,
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      'about:blank',
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );

  let stderrBuf = '';
  const stderrReader = proc.stderr
    ? (async () => {
        try {
          const reader = proc.stderr.getReader();
          const dec = new TextDecoder();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (stderrBuf.length < 4000) stderrBuf += dec.decode(value, { stream: true });
          }
        } catch {
          // ignore on process kill
        }
      })()
    : null;

  let wsUrl = '';
  for (let i = 0; i < 150; i++) {
    try {
      const pages = (await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json())) as Array<{
        type?: string;
        webSocketDebuggerUrl?: string;
      }>;
      const target =
        pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl) ??
        pages.find((p) => p.webSocketDebuggerUrl);
      if (target?.webSocketDebuggerUrl) {
        wsUrl = target.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // Wait for Chrome CDP
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!wsUrl) {
    proc.kill();
    await stderrReader?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `Chrome CDP failed to start on port ${port} (bin=${chromeBin}, exit=${proc.exitCode ?? 'running'}): ${stderrBuf.trim().slice(0, 1000)}`,
    );
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let id = 0;
  let producers = 0;
  const errors: string[] = [];
  const sentActions: string[] = [];
  const pending = new Map<number, (v: unknown) => void>();

  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const args = (msg.params.args as Array<{ value?: unknown; description?: string }>) ?? [];
      errors.push(`[${label}] CONSOLE: ${args.map((a) => a.value ?? a.description).join(' ')}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(`[${label}] EXCEPTION: ${JSON.stringify(msg.params?.exceptionDetails)}`);
    } else if (msg.method === 'Network.webSocketFrameSent') {
      const resp = msg.params?.response as { payloadData?: string } | undefined;
      const p = String(resp?.payloadData ?? '');
      try {
        const frame = JSON.parse(p) as { type?: string; action?: string };
        if (frame.type === 'req' && typeof frame.action === 'string') {
          sentActions.push(frame.action);
        }
      } catch {
        // Ignore non-JSON frames
      }
    } else if (msg.method === 'Network.webSocketFrameReceived') {
      const resp = msg.params?.response as { payloadData?: string } | undefined;
      const p = String(resp?.payloadData ?? '');
      if (p.includes('"ok":false')) {
        errors.push(`[${label}] WS_ERR: ${p.slice(0, 300)}`);
      } else if (p.includes('"producerId"')) {
        producers += 1;
      }
    }
  };

  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const myId = ++id;
      pending.set(myId, resolve as (v: unknown) => void);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  // Hook RTCPeerConnection creation before page loads so we can read real WebRTC stats!
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__meetTestPcs = [];
      const OrigPC = window.RTCPeerConnection;
      window.RTCPeerConnection = function(...args) {
        const pc = new OrigPC(...args);
        window.__meetTestPcs.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = OrigPC.prototype;
      Object.assign(window.RTCPeerConnection, OrigPC);
    `,
  });

  await send('Page.navigate', { url: targetUrl });

  const evalJs = async <T = unknown>(expression: string): Promise<T> => {
    const r = (await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { result?: { value?: T } } };
    return r.result?.result?.value as T;
  };

  return {
    proc,
    dir,
    peer: {
      label,
      evalJs,
      send,
      errors,
      sentActions,
      get producers() {
        return producers;
      },
      close() {
        ws.close();
      },
    },
  };
}

async function joinPeer(peer: PeerHandle, role: 'Doctor' | 'Patient', visitId?: string) {
  await new Promise((r) => setTimeout(r, 2000));
  await peer.evalJs(`(() => {
    const radio = Array.from(document.querySelectorAll('label')).find(l => l.innerText.trim() === '${role}');
    radio?.click();
    ${
      visitId
        ? `const visitRadio = document.querySelector('input[name="visit"][value="${visitId}"]');
    visitRadio?.click();`
        : ''
    }
    setTimeout(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /open visit room/i.test(b.innerText));
      btn?.click();
    }, 100);
  })()`);
  await new Promise((r) => setTimeout(r, 2500));
  await peer.evalJs(`(() => {
    document.querySelectorAll('input[type=checkbox]').forEach(cb => { if (!cb.checked) cb.click(); });
    const btn = Array.from(document.querySelectorAll('button')).find(b => /join consultation/i.test(b.innerText));
    btn?.click();
  })()`);
}

/** Those who may end the call for everyone get a menu first. */
const leaveCall = (peer: PeerHandle) =>
  peer.evalJs(`(async () => {
    document.querySelector('[data-control="leave-menu"]')?.click();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelector('[data-control="leave"]')?.click();
  })()`);

async function inspectMediaStats(peer: PeerHandle) {
  return peer.evalJs<string>(`(async () => {
    const codecs = new Map();
    const out = { outboundVideo: [], inboundVideo: [], inboundAudio: [], videoElements: [], audioElements: 0, meetingState: '' };
    out.meetingState = document.querySelector('[data-meeting-state]')?.getAttribute('data-meeting-state') || '';
    for (const pc of (window.__meetTestPcs || [])) {
      const stats = await pc.getStats();
      stats.forEach((s) => { if (s.type === 'codec') codecs.set(s.id, s.mimeType); });
      stats.forEach((s) => {
        if (s.type === 'outbound-rtp' && s.kind === 'video') {
          out.outboundVideo.push({ rid: s.rid, codec: codecs.get(s.codecId), framesEncoded: s.framesEncoded, bytesSent: s.bytesSent, width: s.frameWidth, height: s.frameHeight });
        }
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          out.inboundVideo.push({ codec: codecs.get(s.codecId), framesDecoded: s.framesDecoded, bytesReceived: s.bytesReceived, width: s.frameWidth, height: s.frameHeight });
        }
        if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          out.inboundAudio.push({ codec: codecs.get(s.codecId), packetsReceived: s.packetsReceived, bytesReceived: s.bytesReceived });
        }
      });
    }
    for (const v of document.querySelectorAll('video')) {
      out.videoElements.push({ w: v.videoWidth, h: v.videoHeight, paused: v.paused, readyState: v.readyState });
    }
    out.audioElements = document.querySelectorAll('audio').length;
    return JSON.stringify(out);
  })()`);
}

interface ParsedMediaStats {
  outboundVideo: Array<{ codec?: string; framesEncoded?: number }>;
  inboundVideo: Array<{ codec?: string; framesDecoded?: number; width?: number; height?: number }>;
  inboundAudio: Array<{ codec?: string; packetsReceived?: number; bytesReceived?: number }>;
  videoElements: Array<{ w: number; h: number; paused: boolean; readyState: number }>;
  audioElements: number;
  meetingState: string;
}

async function runDirectJoinCheck() {
  console.log(`\n[Phase 1] Running real 2-peer Chrome direct-join WebRTC verification against ${baseUrl}...`);
  const a = await openChromePeer(9291, 'doctor');
  const b = await openChromePeer(9292, 'patient');

  try {
    await Promise.all([joinPeer(a.peer, 'Doctor'), joinPeer(b.peer, 'Patient')]);
    await new Promise((r) => setTimeout(r, 6000));

    const statsA = JSON.parse(await inspectMediaStats(a.peer)) as ParsedMediaStats;
    const statsB = JSON.parse(await inspectMediaStats(b.peer)) as ParsedMediaStats;

    console.log('Doctor stats:', JSON.stringify(statsA));
    console.log('Patient stats:', JSON.stringify(statsB));

    const docDecoded = statsA.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const patDecoded = statsB.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const allErrors = [...a.peer.errors, ...b.peer.errors];

    await Promise.all([leaveCall(a.peer), leaveCall(b.peer)]);
    await new Promise((r) => setTimeout(r, 800));

    console.log(`[Phase 1] Summary: docDecoded=${docDecoded}, patDecoded=${patDecoded}, errors=${allErrors.length}`);
    if (allErrors.length > 0) {
      console.error('[Phase 1] Errors:', allErrors);
      throw new Error('The check failed, see above');
    }
    if (docDecoded <= 0 || patDecoded <= 0) {
      console.error('[Phase 1] FAILED: Both peers must decode real remote video frames!');
      throw new Error('The check failed, see above');
    }
    console.log('[Phase 1] PASSED: Both peers encoded & decoded real bidirectional video with 0 errors!');
  } finally {
    a.peer.close();
    b.peer.close();
    a.proc.kill();
    b.proc.kill();
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  }
}

async function runLobbyAdmissionCheck() {
  console.log(`\n[Phase 2] Running real 2-peer Chrome lobby-admission WebRTC verification (MS-07) against ${baseUrl}...`);
  const a = await openChromePeer(9293, 'lobby-doctor', baseUrl);
  const b = await openChromePeer(9294, 'lobby-patient', `${baseUrl}/?lobby=1`);

  try {
    // 1. Doctor joins visit-102 FIRST so clinician audio + video are already flowing before patient enters lobby
    await joinPeer(a.peer, 'Doctor', 'visit-102');
    await new Promise((r) => setTimeout(r, 3500));

    // 2. Patient joins visit-102 into the waiting room lobby
    await joinPeer(b.peer, 'Patient', 'visit-102');
    await new Promise((r) => setTimeout(r, 2500));

    const lobbyState = await b.peer.evalJs<string>(
      `document.querySelector('[data-meeting-state]')?.getAttribute('data-meeting-state') || ''`,
    );
    if (lobbyState !== 'lobby') {
      throw new Error(`Expected patient to be in lobby state before admission, got "${lobbyState}"`);
    }

    // 3. Doctor opens Participants panel and clicks Admit
    await a.peer.evalJs(`(() => {
      const peopleBtn = document.querySelector('[data-toolbar-item="participants"]');
      peopleBtn?.click();
    })()`);
    await new Promise((r) => setTimeout(r, 1000));
    const clickedAdmit = await a.peer.evalJs<boolean>(`(() => {
      const admitBtn = document.querySelector('[data-action="lobby-admit"]');
      if (!admitBtn) return false;
      admitBtn.click();
      return true;
    })()`);
    if (!clickedAdmit) {
      throw new Error('Doctor UI did not show [data-action="lobby-admit"] button for waiting patient');
    }

    // 4. Wait for media setup and real WebRTC frames + audio packets to flow both ways
    await new Promise((r) => setTimeout(r, 6000));

    const statsA = JSON.parse(await inspectMediaStats(a.peer)) as ParsedMediaStats;
    const statsB = JSON.parse(await inspectMediaStats(b.peer)) as ParsedMediaStats;

    const patCapsCalls = b.peer.sentActions.filter((act) => act === 'media.getRouterRtpCapabilities').length;
    const patTransportCalls = b.peer.sentActions.filter((act) => act === 'media.createTransport').length;
    const docDecoded = statsA.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const patDecoded = statsB.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const patAudioPackets = statsB.inboundAudio.reduce((sum, s) => sum + (s.packetsReceived ?? 0), 0);
    const allErrors = [...a.peer.errors, ...b.peer.errors];

    console.log('[Phase 2] Doctor stats:', JSON.stringify(statsA));
    console.log('[Phase 2] Patient stats:', JSON.stringify(statsB));
    console.log(
      `[Phase 2] Summary: patState=${statsB.meetingState}, patCapsCalls=${patCapsCalls}, patTransportCalls=${patTransportCalls}, patDecoded=${patDecoded}, patAudioPackets=${patAudioPackets}, patAudioElements=${statsB.audioElements}, docDecoded=${docDecoded}, errors=${allErrors.length}`,
    );

    await Promise.all([leaveCall(a.peer), leaveCall(b.peer)]);
    await new Promise((r) => setTimeout(r, 800));

    if (allErrors.length > 0) {
      console.error('[Phase 2] Errors:', allErrors);
      throw new Error('The check failed, see above');
    }
    if (statsB.meetingState !== 'connected') {
      console.error(`[Phase 2] FAILED: Expected patient meetingState="connected", got "${statsB.meetingState}"`);
      throw new Error('The check failed, see above');
    }
    if (patCapsCalls !== 1 || patTransportCalls !== 2) {
      console.error(
        `[Phase 2] FAILED: Single-flight media init violated (getRouterRtpCapabilities=${patCapsCalls}, createTransport=${patTransportCalls})`,
      );
      throw new Error('The check failed, see above');
    }
    if (patDecoded <= 0 || patAudioPackets <= 0 || docDecoded <= 0) {
      console.error(
        `[Phase 2] FAILED: Admitted lobby patient must decode clinician video (${patDecoded}) + audio (${patAudioPackets}), and doctor must decode patient video (${docDecoded})!`,
      );
      throw new Error('The check failed, see above');
    }
    console.log('[Phase 2] PASSED: Admitted lobby patient initialized media once and decoded real clinician video + audio with 0 errors!');
  } finally {
    a.peer.close();
    b.peer.close();
    a.proc.kill();
    b.proc.kill();
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  }
}

async function waitFor(peer: PeerHandle, what: string, expr: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await peer.evalJs<boolean>(`Boolean(${expr})`))) {
    if (Date.now() > deadline) {
      const text = await peer.evalJs<string>('document.body.innerText.slice(0, 600)');
      throw new Error(`[${peer.label}] timed out waiting for ${what}. Page shows: ${text}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

const meetingStateIs = (state: string) =>
  `document.querySelector('[data-meeting-state="${state}"]')`;

/** MS-14: the card must fit phone widths in both directions, without sideways scrolling. */
async function checkCardFits(peer: PeerHandle, screen: string) {
  const failures: string[] = [];
  for (const width of [320, 390, 430]) {
    await peer.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    for (const dir of ['ltr', 'rtl']) {
      const box = JSON.parse(
        await peer.evalJs<string>(`(async () => {
          const root = document.querySelector('.meet-root');
          root.setAttribute('dir', '${dir}');
          await new Promise((r) => setTimeout(r, 50)); // Not a frame: headless Chrome may stop painting
          const page = root.getBoundingClientRect();
          const card = root.querySelector('.meet-card').getBoundingClientRect();
          return JSON.stringify({
            start: Math.round(card.left - page.left),
            end: Math.round(page.right - card.right),
            overflow: root.scrollWidth - root.clientWidth,
          });
        })()`),
      ) as { start: number; end: number; overflow: number };
      console.log(`[Phase 3] ${screen} card at ${width}px ${dir}: ${JSON.stringify(box)}`);
      if (box.start < 0 || box.end < 0 || Math.abs(box.start - box.end) > 1 || box.overflow > 0) {
        failures.push(`${screen} ${width}px ${dir} ${JSON.stringify(box)}`);
      }
    }
  }
  await peer.evalJs(`document.querySelector('.meet-root').removeAttribute('dir')`);
  await peer.send('Emulation.clearDeviceMetricsOverride');
  if (failures.length > 0) throw new Error(`Cards do not fit: ${failures.join('; ')}`);
}

async function runDeviceTakeoverCheck() {
  console.log(`\n[Phase 3] Device takeover (MS-10), chat history (MS-09) and card widths (MS-14) against ${baseUrl}...`);
  const doctor = await openChromePeer(9295, 'takeover-doctor');
  const laptop = await openChromePeer(9296, 'takeover-laptop', `${baseUrl}/?lobby=1`);
  const phone = await openChromePeer(9297, 'takeover-phone', `${baseUrl}/?lobby=1`);
  const opened = [doctor, laptop, phone];
  const message = `Take one tablet daily ${Date.now()}`;

  try {
    await joinPeer(doctor.peer, 'Doctor', 'visit-101');
    await waitFor(doctor.peer, 'the doctor to connect', meetingStateIs('connected'));

    await joinPeer(laptop.peer, 'Patient', 'visit-101');
    await waitFor(laptop.peer, 'the laptop to wait in the lobby', meetingStateIs('lobby'));
    await checkCardFits(laptop.peer, 'waiting room');

    // The same patient joins from a second device: the first must say so and stay out
    await joinPeer(phone.peer, 'Patient', 'visit-101');
    await waitFor(phone.peer, 'the phone to wait in the lobby', meetingStateIs('lobby'));
    await waitFor(laptop.peer, 'the laptop to end', meetingStateIs('ended'));
    await waitFor(laptop.peer, 'the reason', `document.body.innerText.includes('from another device')`);
    await checkCardFits(laptop.peer, 'session ended');

    await doctor.peer.evalJs(`document.querySelector('[data-toolbar-item="participants"]').click()`);
    await waitFor(doctor.peer, 'one waiting patient', `document.querySelectorAll('[data-action="lobby-admit"]').length === 1`);
    await doctor.peer.evalJs(`document.querySelector('[data-action="lobby-admit"]').click()`);
    await waitFor(phone.peer, 'the phone to be let in', meetingStateIs('connected'));

    // The doctor writes, the patient's page reloads and joins again: the message must be there
    await doctor.peer.evalJs(`document.querySelector('[data-toolbar-item="chat"]').click()`);
    await waitFor(doctor.peer, 'the chat box', `document.querySelector('.meet-root textarea')`);
    await doctor.peer.evalJs(`document.querySelector('.meet-root textarea').focus()`);
    await doctor.peer.send('Input.insertText', { text: message });
    for (const type of ['keyDown', 'keyUp']) {
      await doctor.peer.send('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        ...(type === 'keyDown' ? { text: '\r' } : {}),
      });
    }
    await waitFor(doctor.peer, 'the sent message', `document.body.innerText.includes('${message}')`);

    await phone.peer.send('Page.navigate', { url: baseUrl });
    await joinPeer(phone.peer, 'Patient', 'visit-101');
    await waitFor(phone.peer, 'the patient to rejoin', meetingStateIs('connected'));
    await phone.peer.evalJs(`document.querySelector('[data-toolbar-item="chat"]').click()`);
    await waitFor(phone.peer, 'the earlier message', `document.body.innerText.includes('${message}')`);

    // After the rejoin the doctor decodes the patient's new video, and sees one patient tile
    await new Promise((r) => setTimeout(r, 3000));
    const stats = JSON.parse(await inspectMediaStats(doctor.peer)) as ParsedMediaStats;
    const decoded = stats.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const patientTiles = await doctor.peer.evalJs<number>(
      `new Set([...document.querySelectorAll('[data-peer-id^="peer-patient"]')].map((el) => el.getAttribute('data-peer-id'))).size`,
    );
    const liveRemoteVideos = await doctor.peer.evalJs<number>(
      `[...document.querySelectorAll('[data-peer-id^="peer-patient"] video')].filter((v) => v.videoWidth > 0 && !v.paused).length`,
    );
    const laptopState = await laptop.peer.evalJs<string>(
      `document.querySelector('[data-meeting-state]').getAttribute('data-meeting-state')`,
    );
    const errors = opened.flatMap((p) => p.peer.errors);
    console.log(
      `[Phase 3] Summary: laptopState=${laptopState}, docDecoded=${decoded}, patientTiles=${patientTiles}, livePatientVideos=${liveRemoteVideos}, errors=${errors.length}`,
    );
    if (laptopState !== 'ended') throw new Error(`The replaced laptop came back: ${laptopState}`);
    if (decoded <= 0) throw new Error('The doctor decoded no video after the patient rejoined');
    if (patientTiles !== 1 || liveRemoteVideos !== 1) {
      throw new Error(`Expected one live patient tile, got ${patientTiles} tiles, ${liveRemoteVideos} videos`);
    }
    if (errors.length > 0) throw new Error(`Page errors: ${errors.join('\n')}`);
    console.log('[Phase 3] PASSED');
  } finally {
    for (const p of opened) {
      p.peer.close();
      p.proc.kill();
    }
    await Promise.all(opened.map((p) => p.proc.exited));
    for (const p of opened) rmSync(p.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function withPeers(
  peers: ReadonlyArray<Awaited<ReturnType<typeof openChromePeer>>>,
  run: () => Promise<void>,
) {
  try {
    await run();
    // After the room closed, the client's own goodbye is answered with NOT_JOINED
    const errors = peers.flatMap((p) => p.peer.errors).filter((e) => !e.includes('NOT_JOINED'));
    if (errors.length > 0) throw new Error(`Page errors: ${errors.join('\n')}`);
  } finally {
    for (const p of peers) {
      p.peer.close();
      p.proc.kill();
    }
    await Promise.all(peers.map((p) => p.proc.exited));
    for (const p of peers) rmSync(p.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const click = (peer: PeerHandle, selector: string) =>
  peer.evalJs(`document.querySelector('${selector}').click()`);

/** What flows through a browser during `ms`. */
async function measureFlow(peer: PeerHandle, ms: number) {
  const read = async () => {
    const stats = JSON.parse(await inspectMediaStats(peer)) as ParsedMediaStats;
    return {
      framesSent: stats.outboundVideo.reduce((sum, s) => sum + (s.framesEncoded ?? 0), 0),
      framesShown: stats.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0),
      audioPackets: stats.inboundAudio.reduce((sum, s) => sum + (s.packetsReceived ?? 0), 0),
    };
  };
  const before = await read();
  await new Promise((r) => setTimeout(r, ms));
  const after = await read();
  return {
    framesSent: after.framesSent - before.framesSent,
    framesShown: after.framesShown - before.framesShown,
    audioPackets: after.audioPackets - before.audioPackets,
  };
}

const usesUdp = `(async () => {
  const pairs = [];
  for (const pc of window.__meetTestPcs) {
    const stats = await pc.getStats();
    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && s.nominated) pairs.push(stats.get(s.localCandidateId)?.protocol);
    });
  }
  return pairs.length > 0 && pairs.every((protocol) => protocol === 'udp');
})()`;

async function runWeakNetworkCheck() {
  console.log(`\n[Phase 4] Audio only on a weak network and back (MS-04) against ${baseUrl}...`);
  const doctor = await openChromePeer(9298, 'weak-doctor');
  const patient = await openChromePeer(9299, 'weak-patient');
  // Chrome applies loss to WebRTC only next to a delay or speed limit set before the call
  const network = (packetLoss: number) =>
    patient.peer.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 1,
      downloadThroughput: 10_000_000,
      uploadThroughput: 10_000_000,
      packetLoss,
    });
  await withPeers([doctor, patient], async () => {
    await network(0);
    await Promise.all([
      joinPeer(doctor.peer, 'Doctor', 'visit-101'),
      joinPeer(patient.peer, 'Patient', 'visit-101'),
    ]);
    await waitFor(doctor.peer, 'the doctor to connect', meetingStateIs('connected'));
    await waitFor(patient.peer, 'the patient to connect', meetingStateIs('connected'));
    await new Promise((r) => setTimeout(r, 4000));
    const healthy = await measureFlow(patient.peer, 2000);
    console.log(`[Phase 4] Healthy: ${JSON.stringify(healthy)}`);
    if (!healthy.framesSent || !healthy.framesShown) throw new Error('No video before the test');
    if (!(await patient.peer.evalJs<boolean>(usesUdp))) {
      throw new Error(
        "The call doesn't use UDP, and Chrome loses packets on nothing else. " +
          'Start the server with MEDIASOUP_ANNOUNCED_IP set to an address of this machine other than 127.0.0.1',
      );
    }

    const started = Date.now();
    await network(35);
    const audioOnlyBanner = `document.querySelector('[data-audio-only-reason="network"]')`;
    await waitFor(patient.peer, 'audio only', audioOnlyBanner, 45_000);
    console.log(`[Phase 4] Audio only after ${Math.round((Date.now() - started) / 1000)} s`);
    await new Promise((r) => setTimeout(r, 1500));
    const weak = await measureFlow(patient.peer, 2000);
    console.log(`[Phase 4] Weak: ${JSON.stringify(weak)}`);
    if (weak.framesSent > 0 || weak.framesShown > 0) throw new Error('Video still flows');
    if (weak.audioPackets === 0) throw new Error('Audio stopped too');
    if (doctor.peer.sentActions.includes('media.setAudioOnly')) {
      throw new Error("The doctor's side took the patient's weak network for its own");
    }

    const recovering = Date.now();
    await network(0);
    await waitFor(patient.peer, 'video to come back', `!${audioOnlyBanner}`, 90_000);
    console.log(`[Phase 4] Video back after ${Math.round((Date.now() - recovering) / 1000)} s`);
    await new Promise((r) => setTimeout(r, 3000));
    const back = await measureFlow(patient.peer, 2000);
    console.log(`[Phase 4] Recovered: ${JSON.stringify(back)}`);
    if (!back.framesSent || !back.framesShown) throw new Error('Video did not come back');
    if (doctor.peer.sentActions.includes('media.setAudioOnly')) {
      throw new Error("The doctor's side took the patient's weak network for its own");
    }
    console.log('[Phase 4] PASSED');
  });
}

async function admitPatient(doctor: PeerHandle, patient: PeerHandle, visitId: string) {
  await joinPeer(doctor, 'Doctor', visitId);
  await waitFor(doctor, 'the doctor to connect', meetingStateIs('connected'));
  await joinPeer(patient, 'Patient', visitId);
  await waitFor(patient, 'the patient to wait', meetingStateIs('lobby'));
  await click(doctor, '[data-toolbar-item="participants"]');
  await waitFor(doctor, 'the waiting patient', `document.querySelector('[data-action="lobby-admit"]')`);
}

async function endForEveryone(doctor: PeerHandle, patient: PeerHandle) {
  if (await patient.evalJs<boolean>(`Boolean(document.querySelector('[data-control="leave-menu"]'))`)) {
    throw new Error('The patient is offered to end the call for everyone');
  }
  await click(doctor, '[data-control="leave-menu"]');
  await waitFor(doctor, 'the menu', `document.querySelector('[data-control="end-for-everyone"]')`);
  await click(doctor, '[data-control="end-for-everyone"]');
  await waitFor(doctor, 'the question', `document.querySelector('[data-confirm-dialog]')?.open`);
  if (!(await patient.evalJs(`Boolean(${meetingStateIs('connected')})`))) {
    throw new Error('The call ended before it was confirmed');
  }
  await click(doctor, '[data-confirm-dialog] [data-action="confirm"]');
  await Promise.all([
    waitFor(doctor, 'the doctor to end', meetingStateIs('ended')),
    waitFor(patient, 'the patient to end', meetingStateIs('ended')),
  ]);
}

async function runEndForEveryoneCheck() {
  console.log(`\n[Phase 5] Waiting room (MS-13) and end for everyone (MS-08) against ${baseUrl}...`);
  const doctor = await openChromePeer(9300, 'end-doctor');
  const patient = await openChromePeer(9301, 'end-patient', `${baseUrl}/?lobby=1`);
  await withPeers([doctor, patient], async () => {
    await admitPatient(doctor.peer, patient.peer, 'visit-102');
    // Closing the tab without a word: away first, never let in
    await patient.peer.send('Page.navigate', { url: 'about:blank' });
    await waitFor(doctor.peer, 'the patient to be away', `document.querySelector('[data-lobby-peer-id][data-away] [data-action="lobby-admit"]')?.disabled`);
    // Back in the history: the browser either kept the page, which reconnects, or loads it anew
    await patient.peer.evalJs('history.back()');
    await new Promise((r) => setTimeout(r, 1500));
    const kept = await patient.peer.evalJs<boolean>(`Boolean(document.querySelector('[data-meeting-state]'))`);
    console.log(`[Phase 5] The browser ${kept ? 'kept' : 'reloaded'} the page the patient left`);
    if (!kept) await joinPeer(patient.peer, 'Patient', 'visit-102');
    await waitFor(patient.peer, 'the patient to wait again', meetingStateIs('lobby'));
    await waitFor(doctor.peer, 'the patient to be back', `document.querySelectorAll('[data-lobby-peer-id]:not([data-away])').length === 1`);
    // Leaving with the button: gone at once
    await patient.peer.evalJs(`[...document.querySelectorAll('button')].find((b) => /leave waiting room/i.test(b.innerText)).click()`);
    await waitFor(doctor.peer, 'an empty waiting room', `document.querySelectorAll('[data-lobby-peer-id]').length === 0`, 3000);

    await patient.peer.send('Page.navigate', { url: `${baseUrl}/?lobby=1` });
    await joinPeer(patient.peer, 'Patient', 'visit-102');
    await waitFor(doctor.peer, 'the patient again', `document.querySelector('[data-action="lobby-admit"]')`);
    await click(doctor.peer, '[data-action="lobby-admit"]');
    await waitFor(patient.peer, 'the patient to be let in', meetingStateIs('connected'));
    await endForEveryone(doctor.peer, patient.peer);
    console.log('[Phase 5] PASSED');
  });
}

/** Needs a server with a recorder and `AUTOMATIC_RECORDING=true`, so it only runs when asked for. */
async function runAutomaticRecordingCheck() {
  console.log(`\n[Phase 6] Automatic recording (MS-03) against ${baseUrl}...`);
  const visitId = 'visit-101';
  const doctor = await openChromePeer(9302, 'rec-doctor');
  const patient = await openChromePeer(9303, 'rec-patient', `${baseUrl}/?lobby=1`);
  const status = async () =>
    ((await fetch(`${baseUrl}/api/visits/${visitId}`).then((r) => r.json())) as { recordingStatus: string })
      .recordingStatus;
  const waitForStatus = async (wanted: readonly string[], timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const now = await status();
      if (wanted.includes(now)) return now;
      if (Date.now() > deadline) throw new Error(`Recording is "${now}", expected ${wanted.join(' or ')}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  await withPeers([doctor, patient], async () => {
    await admitPatient(doctor.peer, patient.peer, visitId);
    if ((await status()) !== 'idle') throw new Error('It records before anyone was let in');
    await click(doctor.peer, '[data-action="lobby-admit"]');
    await waitFor(patient.peer, 'the patient to be let in', meetingStateIs('connected'));
    for (const { peer } of [doctor, patient]) {
      await waitFor(peer, 'the consent question', `document.querySelector('[data-consent-action="accept"]')`);
      await click(peer, '[data-consent-action="accept"]');
    }
    await waitForStatus(['recording'], 15_000);
    await waitFor(patient.peer, 'the recording badge', `document.querySelector('[data-recording-badge="recording"]')`);
    if (await doctor.peer.evalJs(`Boolean(document.querySelector('[data-toolbar-item="recording"]'))`)) {
      throw new Error('The doctor is offered to stop an automatic recording');
    }
    console.log('[Phase 6] Recording by itself; filming 6 s');
    await new Promise((r) => setTimeout(r, 6000));
    await endForEveryone(doctor.peer, patient.peer);
    console.log(`[Phase 6] After the end: ${await waitForStatus(['composing', 'transcribing', 'ready'], 20_000)}`);
    console.log('[Phase 6] PASSED');
  });
}

/** Stops or continues every process of a browser, as if its line went silent without closing. */
function signalBrowser(proc: { readonly pid: number }, signal: 'SIGSTOP' | 'SIGCONT') {
  const rows = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid='])
    .stdout.toString()
    .trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number));
  const pids = new Set([proc.pid]);
  for (let size = 0; size !== pids.size; ) {
    size = pids.size;
    for (const [pid, parent] of rows) if (pids.has(parent!)) pids.add(pid!);
  }
  for (const pid of pids) process.kill(pid, signal);
}

async function sendChat(peer: PeerHandle, text: string) {
  await peer.evalJs(`(async () => {
    const box = document.querySelector('.meet-chat__input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(text)});
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    box.closest('form').requestSubmit();
  })()`);
}

async function runDroppedConnectionCheck() {
  console.log(`\n[Phase 7] Dropped connections (MS-19, MS-20, MS-23) against ${baseUrl}...`);
  const visitId = 'visit-101';
  const doctor = await openChromePeer(9304, 'drop-doctor');
  const patient = await openChromePeer(9305, 'drop-patient');
  const away = `Boolean(document.querySelector('[data-away="true"]'))`;
  const seen = `document.querySelectorAll('[data-peer-id]:not([data-away])').length >= 2`;
  const timed = async (what: string, expr: string, limitMs: number) => {
    const start = Date.now();
    await waitFor(doctor.peer, what, expr, limitMs);
    console.log(`[Phase 7] ${what} after ${((Date.now() - start) / 1000).toFixed(1)} s`);
  };
  await withPeers([doctor, patient], async () => {
    await joinPeer(doctor.peer, 'Doctor', visitId);
    await joinPeer(patient.peer, 'Patient', visitId);
    await waitFor(doctor.peer, 'the patient in the call', seen);
    for (const { peer } of [doctor, patient]) {
      await waitFor(peer, 'the call screen', `document.querySelector('[data-toolbar-item="chat"]')`);
      await click(peer, '[data-toolbar-item="chat"]');
      await waitFor(peer, 'the chat', `document.querySelector('.meet-chat__input')`);
    }

    signalBrowser(patient.proc, 'SIGSTOP');
    try {
      await timed('A silent line shows as lost', away, 10_000);
      for (const n of [1, 2, 3]) {
        await sendChat(doctor.peer, `missed message ${n}`);
        await waitFor(doctor.peer, `message ${n} to be sent`, `[...document.querySelectorAll('[data-message-id]')].some((m) => m.innerText.includes('missed message ${n}'))`, 5000);
      }
    } finally {
      signalBrowser(patient.proc, 'SIGCONT');
    }
    await timed('The patient is back', `!${away} && ${seen}`, 20_000);
    await waitFor(patient.peer, 'the missed messages', `[1, 2, 3].every((n) => document.body.innerText.includes('missed message ' + n))`);

    for (const round of [1, 2, 3]) {
      await patient.peer.send('Page.navigate', { url: 'about:blank' });
      await timed(`A closed page shows as lost (${round})`, away, 5000);
      await patient.peer.send('Page.navigate', { url: baseUrl });
      await joinPeer(patient.peer, 'Patient', visitId);
      await waitFor(patient.peer, 'the patient to connect', meetingStateIs('connected'));
      await waitFor(doctor.peer, 'the patient again', `!${away} && ${seen}`);
    }
    const people = await doctor.peer.evalJs<number>(`new Set([...document.querySelectorAll('[data-peer-id]')].map((e) => e.dataset.peerId)).size`);
    if (people !== 2) throw new Error(`${people} people in the call after three rejoins`);
    const flow = await measureFlow(doctor.peer, 2000);
    console.log(`[Phase 7] Doctor after the last rejoin: ${JSON.stringify(flow)}`);
    if (flow.framesShown <= 0 || flow.audioPackets <= 0) throw new Error('No media after a rejoin');
    console.log('[Phase 7] PASSED');
  });
}

async function main() {
  const phases = [
    runDirectJoinCheck,
    runLobbyAdmissionCheck,
    runDeviceTakeoverCheck,
    runWeakNetworkCheck,
    runEndForEveryoneCheck,
    runAutomaticRecordingCheck,
    runDroppedConnectionCheck,
  ];
  const only = process.argv[3];
  for (const [index, run] of phases.entries()) {
    if (only ? only === String(index + 1) : run !== runAutomaticRecordingCheck) await run();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
