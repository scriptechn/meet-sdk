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
  readonly errors: string[];
  readonly producers: number;
  readonly close: () => void;
}

async function openChromePeer(port: number, label: string): Promise<{ proc: ReturnType<typeof spawn>; dir: string; peer: PeerHandle }> {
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

  await send('Page.navigate', { url: baseUrl });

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
      errors,
      get producers() {
        return producers;
      },
      close() {
        ws.close();
      },
    },
  };
}

async function joinPeer(peer: PeerHandle, role: 'Doctor' | 'Patient') {
  await new Promise((r) => setTimeout(r, 2000));
  await peer.evalJs(`(() => {
    const radio = Array.from(document.querySelectorAll('label')).find(l => l.innerText.trim() === '${role}');
    radio?.click();
    const btn = Array.from(document.querySelectorAll('button')).find(b => /open visit room/i.test(b.innerText));
    btn?.click();
  })()`);
  await new Promise((r) => setTimeout(r, 2500));
  await peer.evalJs(`(() => {
    document.querySelectorAll('input[type=checkbox]').forEach(cb => { if (!cb.checked) cb.click(); });
    const btn = Array.from(document.querySelectorAll('button')).find(b => /join consultation/i.test(b.innerText));
    btn?.click();
  })()`);
}

async function inspectVideoStats(peer: PeerHandle) {
  return peer.evalJs<string>(`(async () => {
    const codecs = new Map();
    const out = { outboundVideo: [], inboundVideo: [], videoElements: [] };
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
      });
    }
    for (const v of document.querySelectorAll('video')) {
      out.videoElements.push({ w: v.videoWidth, h: v.videoHeight, paused: v.paused, readyState: v.readyState });
    }
    return JSON.stringify(out);
  })()`);
}

async function main() {
  console.log(`Running real 2-peer Chrome WebRTC verification against ${baseUrl}...`);
  const a = await openChromePeer(9291, 'doctor');
  const b = await openChromePeer(9292, 'patient');

  try {
    await Promise.all([joinPeer(a.peer, 'Doctor'), joinPeer(b.peer, 'Patient')]);
    await new Promise((r) => setTimeout(r, 6000));

    const statsA = JSON.parse(await inspectVideoStats(a.peer)) as {
      outboundVideo: Array<{ codec?: string; framesEncoded?: number }>;
      inboundVideo: Array<{ codec?: string; framesDecoded?: number; width?: number; height?: number }>;
    };
    const statsB = JSON.parse(await inspectVideoStats(b.peer)) as typeof statsA;

    console.log('Doctor stats:', JSON.stringify(statsA));
    console.log('Patient stats:', JSON.stringify(statsB));

    const docDecoded = statsA.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const patDecoded = statsB.inboundVideo.reduce((sum, s) => sum + (s.framesDecoded ?? 0), 0);
    const allErrors = [...a.peer.errors, ...b.peer.errors];

    // Leave cleanly before exiting
    await Promise.all([
      a.peer.evalJs(`document.querySelector('button[aria-label*="Leave"], button[aria-label*="End"]')?.click()`),
      b.peer.evalJs(`document.querySelector('button[aria-label*="Leave"], button[aria-label*="End"]')?.click()`),
    ]);
    await new Promise((r) => setTimeout(r, 800));

    console.log(`Summary: docDecoded=${docDecoded}, patDecoded=${patDecoded}, errors=${allErrors.length}`);
    if (allErrors.length > 0) {
      console.error('Errors:', allErrors);
      process.exit(1);
    }
    if (docDecoded <= 0 || patDecoded <= 0) {
      console.error('FAILED: Both peers must decode real remote video frames!');
      process.exit(1);
    }
    console.log('PASSED: Both peers encoded & decoded real bidirectional video with 0 errors!');
  } finally {
    a.peer.close();
    b.peer.close();
    a.proc.kill();
    b.proc.kill();
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  }
}

void main();
