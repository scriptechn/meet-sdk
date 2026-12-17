#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOPOLOGICAL_PACKAGES } from './build-packages.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

const SERVER_SHARED_PACKAGES = [
  'protocol',
  'storage-s3',
  'media-worker',
  'egress-recorder',
  'egress-transcription',
  'server',
  'nestjs',
];

const NESTJS_VERSION = '12.7.2';

function resolveBunBin() {
  const candidates = [
    process.env.BUN_BIN,
    'bun',
    join(homedir(), '.bun', 'bin', 'bun'),
  ].filter(Boolean);

  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'pipe' });
    if (res.status === 0) return bin;
  }
  throw new Error('Could not find `bun` executable on PATH or ~/.bun/bin/bun');
}

function collectExportTargets(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectExportTargets(child, out);
  }
  return out;
}

function isRawTypeScriptPath(target) {
  if (target.endsWith('.d.ts') || target.endsWith('.d.mts') || target.endsWith('.d.cts')) {
    return false;
  }
  return /\.(ts|tsx|mts|cts)$/.test(target);
}

function assertNoWorkspaceOrCatalogLeaks(pkgName, pkgJson) {
  const depFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  for (const field of depFields) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string') continue;
      assert.ok(
        !spec.startsWith('workspace:') && !spec.startsWith('catalog:'),
        `[${pkgName}] Leaked protocol specifier in ${field}.${depName}: "${spec}"`,
      );
    }
  }
}

function assertTarballTargetsExist(pkgName, pkgJson, extractedPkgDir) {
  const targets = [];

  if (typeof pkgJson.main === 'string') targets.push({ field: 'main', path: pkgJson.main });
  if (typeof pkgJson.types === 'string') targets.push({ field: 'types', path: pkgJson.types });
  if (typeof pkgJson['react-native'] === 'string') {
    targets.push({ field: 'react-native', path: pkgJson['react-native'] });
  }
  if (typeof pkgJson.bin === 'string') {
    targets.push({ field: 'bin', path: pkgJson.bin });
  } else if (pkgJson.bin && typeof pkgJson.bin === 'object') {
    for (const [binName, binPath] of Object.entries(pkgJson.bin)) {
      if (typeof binPath === 'string') targets.push({ field: `bin.${binName}`, path: binPath });
    }
  }
  if (pkgJson.exports) {
    for (const expPath of collectExportTargets(pkgJson.exports)) {
      targets.push({ field: 'exports', path: expPath });
    }
  }

  assert.ok(targets.length > 0, `[${pkgName}] Expected at least one main/types/exports target`);

  for (const target of targets) {
    assert.ok(
      !isRawTypeScriptPath(target.path),
      `[${pkgName}] Raw TypeScript path forbidden in ${target.field}: "${target.path}"`,
    );
    const resolved = join(extractedPkgDir, target.path);
    assert.ok(
      existsSync(resolved),
      `[${pkgName}] Target in ${target.field} ("${target.path}") is missing inside packed tarball`,
    );
  }
}

async function verifyExtractedSpecialPackages(dir, extractedPkgDir) {
  if (dir === 'media-worker') {
    const cliPath = join(extractedPkgDir, 'dist', 'cli.js');
    const firstLine = readFileSync(cliPath, 'utf8').split(/\r?\n/, 1)[0];
    assert.equal(
      firstLine,
      '#!/usr/bin/env node',
      `[media-worker] Expected dist/cli.js shebang "#!/usr/bin/env node", got "${firstLine}"`,
    );
    const mode = statSync(cliPath).mode;
    assert.ok(
      (mode & 0o111) !== 0,
      `[media-worker] Expected dist/cli.js inside tarball to be executable (mode=${mode.toString(8)})`,
    );
  }

  if (dir === 'web') {
    const cssPath = join(extractedPkgDir, 'dist', 'styles.css');
    assert.ok(statSync(cssPath).size > 0, '[web] dist/styles.css must be non-empty');
  }

  if (dir === 'react-native' || dir === 'react-native-callkit') {
    const pluginPath = join(extractedPkgDir, 'app.plugin.js');
    const req = createRequire(import.meta.url);
    const plugin = req(pluginPath);
    assert.equal(
      typeof plugin,
      'function',
      `[${dir}] require(app.plugin.js) must export a config plugin function`,
    );
    const resolveOptions = plugin.resolveOptions ?? plugin._internal?.resolveOptions;
    assert.equal(typeof resolveOptions, 'function', `[${dir}] app.plugin.js missing resolveOptions`);
    const resolved = resolveOptions({});
    assert.ok(resolved && typeof resolved === 'object', `[${dir}] resolveOptions({}) failed`);
  }

  if (dir === 'react-native-callkit') {
    const mod = await import(pathToFileURL(join(extractedPkgDir, 'dist', 'index.js')).href);
    assert.equal(typeof mod.createCallKitPushPayload, 'function');
    assert.equal(typeof mod.voipPushHeaders, 'function');
    assert.equal(typeof mod.deriveSystemCallUUID, 'function');
    const payload = mod.createCallKitPushPayload({
      type: 'incoming',
      callId: 'visit-node26-1',
      displayName: 'Dr. Node26',
      mediaType: 'video',
    });
    assert.equal(payload.meetCallKit.callId, 'visit-node26-1');
    const headers = mod.voipPushHeaders('com.example.telemed');
    assert.equal(headers['apns-push-type'], 'voip');
    assert.equal(headers['apns-expiration'], '0');
  }
}

function buildConsumerTestSource() {
  return `import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Body, Controller, Get, Module, Param, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

// 1. Direct ESM import of ALL 7 server/shared packages from node_modules under pure Node 26
import * as protocol from '@scriptechn/meet-protocol';
import * as storageS3 from '@scriptechn/meet-storage-s3';
import * as mediaWorker from '@scriptechn/meet-media-worker';
import * as egressRecorder from '@scriptechn/meet-egress-recorder';
import * as egressTranscription from '@scriptechn/meet-egress-transcription';
import * as meetServer from '@scriptechn/meet-server';
import * as meetNestjs from '@scriptechn/meet-nestjs';

const require = createRequire(import.meta.url);
const nestCorePkg = require('@nestjs/core/package.json');
console.log('[consumer] Node:', process.version, '| @nestjs/core:', nestCorePkg.version);
assert.ok(
  nestCorePkg.version.startsWith('12.'),
  \`Expected @nestjs/core 12.x, got \${nestCorePkg.version}\`,
);

// 2. Verify @scriptechn/meet-protocol schemas & WebCrypto ECDH + AES-256-GCM envelope crypto
const parsedReq = protocol.WireRequestFrameSchema.parse({
  type: 'req',
  id: 'req-1',
  action: 'session.join',
  data: { roomId: 'visit-101', token: 'tok-1' },
});
assert.equal(parsedReq.action, 'session.join');

const clientKp = await protocol.generateEcdhKeyPair();
const serverKp = await protocol.generateEcdhKeyPair();
const salt = 'visit-101:sess-1';
const clientKey = await protocol.deriveSessionAesKey({
  privateKey: clientKp.privateKey,
  peerPublicKeyRaw: serverKp.publicKeyRaw,
  salt,
});
const serverKey = await protocol.deriveSessionAesKey({
  privateKey: serverKp.privateKey,
  peerPublicKeyRaw: clientKp.publicKeyRaw,
  salt,
});
const envelope = await protocol.encryptEnvelope({
  key: clientKey,
  kid: 'k1',
  aad: 'visit-101:chat',
  payload: { text: 'Patient vitals nominal' },
});
const decrypted = await protocol.decryptEnvelope({
  key: serverKey,
  envelope,
  expectedAad: 'visit-101:chat',
});
assert.deepEqual(decrypted, { text: 'Patient vitals nominal' });
console.log('[consumer] protocol schemas + ECDH/AES-256-GCM crypto OK');

// 3. Verify @scriptechn/meet-storage-s3 exports & memory adapter round-trip
assert.equal(typeof storageS3.createS3StorageAdapter, 'function');
assert.equal(typeof storageS3.createMemoryStorageAdapter, 'function');
const memStorage = storageS3.createMemoryStorageAdapter({ baseUrl: 'https://storage.local' });
const objectKey = 'rooms/visit-101/lab-report.pdf';
const upload = await memStorage.createPresignedUpload({
  key: objectKey,
  contentType: 'application/pdf',
  contentLength: 12,
  expiresInSeconds: 300,
});
assert.ok(upload.uploadUrl.includes(objectKey));
await memStorage.putObject({
  key: objectKey,
  body: new TextEncoder().encode('hello-pdf-12'),
  contentType: 'application/pdf',
});
const head = await memStorage.headObject(objectKey);
assert.equal(head.exists, true);
assert.equal(head.size, 12);
console.log('[consumer] storage-s3 exports & MemoryStorageAdapter OK');

// 4. Verify @scriptechn/meet-egress-recorder exports
assert.equal(typeof egressRecorder.createRecorderEgressDriver, 'function');
assert.equal(typeof egressRecorder.buildRecorderRtpCapabilities, 'function');
const recorderCaps = egressRecorder.buildRecorderRtpCapabilities({
  codecs: [
    { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, preferredPayloadType: 111 },
    { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, preferredPayloadType: 96 },
  ],
  headerExtensions: [],
});
assert.ok(Array.isArray(recorderCaps.codecs) && recorderCaps.codecs.length === 2);
console.log('[consumer] egress-recorder exports OK');

// 5. Verify @scriptechn/meet-egress-transcription exports & mock pipeline
assert.equal(typeof egressTranscription.createTranscriptionPipeline, 'function');
assert.equal(typeof egressTranscription.createElevenLabsScribeSttProvider, 'function');
assert.equal(typeof egressTranscription.createMockSttProvider, 'function');
const mockStt = egressTranscription.createMockSttProvider();
const mockSegments = await mockStt.transcribeTrack({
  recordingId: 'rec-1',
  roomId: 'visit-101',
  peerId: 'peer-doc-1',
  participantId: 'doc-1',
  displayName: 'Dr. Rivera',
  role: 'doctor',
  trackKey: 'tracks/doc-1.ogg',
  audio: new Uint8Array([1, 2, 3]),
  mimeType: 'audio/ogg',
});
assert.ok(Array.isArray(mockSegments) && mockSegments.length > 0);
console.log('[consumer] egress-transcription exports & MockSttProvider OK');

// 6. Verify @scriptechn/meet-media-worker exports & node_modules/.bin/meet-media-worker CLI
assert.equal(typeof mediaWorker.createEmbeddedMediaDriver, 'function');
assert.equal(typeof mediaWorker.createRemoteMediaDriver, 'function');
assert.equal(typeof mediaWorker.startMediaWorker, 'function');
assert.equal(typeof mediaWorker.runMediaWorkerCli, 'function');

const binPath = join(process.cwd(), 'node_modules', '.bin', 'meet-media-worker');
assert.ok(existsSync(binPath), 'node_modules/.bin/meet-media-worker must exist');
const realBinPath = realpathSync(binPath);
assert.ok(realBinPath.endsWith('dist/cli.js'), \`Expected bin to resolve to dist/cli.js, got \${realBinPath}\`);
const binFirstLine = readFileSync(realBinPath, 'utf8').split(/\\r?\\n/, 1)[0];
assert.equal(binFirstLine, '#!/usr/bin/env node');
assert.ok((statSync(realBinPath).mode & 0o111) !== 0, 'meet-media-worker bin must be executable');

// Execute the CLI binary directly with pure Node 26 (without REDIS_URL) and verify structured error
const cliRun = spawnSync(process.execPath, [binPath], {
  env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '' },
  encoding: 'utf8',
});
assert.equal(cliRun.status, 1, 'meet-media-worker CLI without REDIS_URL should exit 1');
const parsedErr = JSON.parse(cliRun.stderr.trim());
assert.equal(parsedErr.service, 'meet-media-worker');
assert.match(parsedErr.message, /REDIS_URL/);
console.log('[consumer] media-worker exports + bin shebang & Node 26 CLI execution OK');

// 7. Boot a REAL NestJS 12.7.2 Express application with MeetingModule.forRoot(...)
class StubMediaDriver {
  mode = 'embedded';
  seq = 0;
  async listHealthyNodes() { return []; }
  async createRouter() {
    return { nodeId: 'node-verify-1', routerId: \`router_\${++this.seq}\`, rtpCapabilities: { codecs: [] } };
  }
  async closeRouter() {}
  async getRouterRtpCapabilities() { return { codecs: [] }; }
  async createWebRtcTransport() {
    return { id: \`tr_\${++this.seq}\`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
  }
  async connectWebRtcTransport() {}
  async restartIce() { return {}; }
  async closeTransport() {}
  async produce() { return { producerId: \`prod_\${++this.seq}\` }; }
  async closeProducer() {}
  async pauseProducer() {}
  async resumeProducer() {}
  async consume(params) {
    return {
      id: \`cons_\${++this.seq}\`,
      producerId: params.producerId,
      kind: 'audio',
      rtpParameters: {},
      type: 'simple',
      producerPaused: false,
    };
  }
  async closeConsumer() {}
  async pauseConsumer() {}
  async resumeConsumer() {}
  async setConsumerPreferredLayers() {}
  async setConsumerPriority() {}
  async requestConsumerKeyFrame() {}
  async createPlainTransport() { return { id: \`plain_\${++this.seq}\`, ip: '127.0.0.1', port: 40000 }; }
  async connectPlainTransport() {}
  async pipeProducerToRouter() { return { pipedProducerId: \`piped_\${++this.seq}\` }; }
  async close() {}
}

const meetings = new Map();
const tokens = new Map();

function applyDecorators(decorators, target, key, desc) {
  return Reflect.decorate(decorators, target, key, desc);
}

class MeetingsController {
  constructor(meetingServer) {
    this.meetingServer = meetingServer;
  }

  health() {
    return {
      ok: true,
      podId: this.meetingServer.podId,
      nestVersion: nestCorePkg.version,
      nodeVersion: process.version,
    };
  }

  createMeeting(body) {
    const roomId = body?.roomId || \`visit-\${meetings.size + 1}\`;
    meetings.set(roomId, { roomId, createdAt: Date.now() });
    return { roomId };
  }

  mintToken(roomId, body) {
    if (!meetings.has(roomId)) {
      return { error: 'NOT_FOUND' };
    }
    const token = \`tok_\${roomId}_\${tokens.size + 1}\`;
    tokens.set(token, {
      roomId,
      participantId: body?.participantId || 'doc-1',
      displayName: body?.displayName || 'Dr. Node26',
      role: body?.role || 'doctor',
    });
    return { roomId, token };
  }
}

applyDecorators(
  [Get('health')],
  MeetingsController.prototype,
  'health',
  Object.getOwnPropertyDescriptor(MeetingsController.prototype, 'health'),
);
applyDecorators(
  [
    Post(),
    (target, key, desc) => {
      Body()(target, key, 0);
      return desc;
    },
  ],
  MeetingsController.prototype,
  'createMeeting',
  Object.getOwnPropertyDescriptor(MeetingsController.prototype, 'createMeeting'),
);
applyDecorators(
  [
    Post(':roomId/token'),
    (target, key, desc) => {
      Param('roomId')(target, key, 0);
      Body()(target, key, 1);
      return desc;
    },
  ],
  MeetingsController.prototype,
  'mintToken',
  Object.getOwnPropertyDescriptor(MeetingsController.prototype, 'mintToken'),
);
meetNestjs.InjectMeetingServer()(MeetingsController, undefined, 0);
Reflect.defineMetadata('design:paramtypes', [meetServer.MeetingServer], MeetingsController);
Controller('meetings')(MeetingsController);

class AppModule {}
Module({
  imports: [
    meetNestjs.MeetingModule.forRoot({
      global: true,
      podId: 'node26-verify-pod',
      path: '/meet-ws',
      media: new StubMediaDriver(),
      storage: memStorage,
      auth: {
        async authorizeJoin(ctx) {
          const entry = tokens.get(ctx.token);
          if (!entry || entry.roomId !== ctx.roomId) {
            return { denied: true, reason: 'Invalid token' };
          }
          return {
            participantId: entry.participantId,
            displayName: entry.displayName,
            role: entry.role,
            permissions: [...protocol.ALL_PERMISSIONS],
          };
        },
      },
      ice: {
        async getIceServers() {
          return [{ urls: 'stun:stun.node26.local:3478' }];
        },
      },
    }),
  ],
  controllers: [MeetingsController],
})(AppModule);

const app = await NestFactory.create(AppModule, { logger: false });
await app.listen(0, '127.0.0.1');

const address = app.getHttpServer().address();
const port = typeof address === 'object' && address ? address.port : 0;
assert.ok(port > 0, 'Expected ephemeral NestJS HTTP port');
const baseUrl = \`http://127.0.0.1:\${port}\`;

// Exercise REST health, meeting creation, and join token minting
const healthRes = await fetch(\`\${baseUrl}/meetings/health\`);
assert.equal(healthRes.status, 200);
const healthJson = await healthRes.json();
assert.equal(healthJson.ok, true);
assert.equal(healthJson.podId, 'node26-verify-pod');

const createRes = await fetch(\`\${baseUrl}/meetings\`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ roomId: 'consult-node26-1' }),
});
assert.equal(createRes.status, 201);
const created = await createRes.json();
assert.equal(created.roomId, 'consult-node26-1');

const tokenRes = await fetch(\`\${baseUrl}/meetings/consult-node26-1/token\`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ participantId: 'doc-42', displayName: 'Dr. Rivera', role: 'doctor' }),
});
assert.equal(tokenRes.status, 201);
const { token } = await tokenRes.json();
assert.ok(typeof token === 'string' && token.length > 0);

// Exercise live WebSocket signaling on /meet-ws via Node 26 native WebSocket
const ws = new WebSocket(\`ws://127.0.0.1:\${port}/meet-ws\`);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', () => resolve(), { once: true });
  ws.addEventListener('error', () => reject(new Error('WS failed to connect')), { once: true });
});

function wsRpc(action, data = {}) {
  const id = \`rpc_\${Math.random().toString(36).slice(2)}\`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(\`Timeout on \${action}\`)), 5000);
    const onMessage = (ev) => {
      const frame = JSON.parse(String(ev.data));
      if (frame.type === 'res' && frame.id === id) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        if (!frame.ok) reject(new Error(frame.error?.code || 'RPC_ERROR'));
        else resolve(frame.data);
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'req', id, action, data }));
  });
}

const snapshot = await wsRpc('session.join', {
  roomId: 'consult-node26-1',
  token,
});
assert.equal(snapshot.roomId, 'consult-node26-1');
assert.equal(snapshot.status, 'joined');
assert.equal(snapshot.me.displayName, 'Dr. Rivera');
assert.equal(snapshot.iceServers[0]?.urls, 'stun:stun.node26.local:3478');

const chatResp = await wsRpc('chat.send', {
  text: 'Hello from NestJS 12 + Node 26!',
});
assert.equal(chatResp.message.text, 'Hello from NestJS 12 + Node 26!');

const closeCodePromise = new Promise((resolve) => {
  ws.addEventListener('close', (ev) => resolve(ev.code), { once: true });
});
await app.close();
const closeCode = await closeCodePromise;
assert.equal(closeCode, 1001);

console.log('[consumer] Real NestJS 12.7.2 REST + /meet-ws WS + clean shutdown OK');
`;
}

async function main() {
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  assert.ok(
    nodeMajor >= 20,
    `Expected Node >= 20 to run clean-consumer verification (running ${process.version})`,
  );
  console.log(`[verify-node] Starting clean-consumer verification on Node ${process.version}`);

  // Ensure every package has built dist/
  for (const dir of TOPOLOGICAL_PACKAGES) {
    const distIndex = join(ROOT_DIR, 'packages', dir, 'dist', 'index.js');
    if (!existsSync(distIndex)) {
      throw new Error(
        `Missing packages/${dir}/dist/index.js — run \`bun run build\` before verifying packages.`,
      );
    }
  }

  const bunBin = resolveBunBin();
  const workDir = mkdtempSync(join(tmpdir(), 'meet-sdk-node-verify-'));
  const tarballsDir = join(workDir, 'tarballs');
  const inspectDir = join(workDir, 'inspect');
  const consumerDir = join(workDir, 'consumer');
  mkdirSync(tarballsDir, { recursive: true });
  mkdirSync(inspectDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  const keepTmp = process.env.KEEP_VERIFY_TMP === '1';

  try {
    const packedByName = new Map();
    const packedByDir = new Map();

    // 1. Pack all 12 packages via `bun pm pack` and audit every tarball
    for (const dir of TOPOLOGICAL_PACKAGES) {
      const pkgDir = join(ROOT_DIR, 'packages', dir);
      const tarballPath = join(tarballsDir, `${dir}.tgz`);
      execFileSync(
        bunBin,
        ['pm', 'pack', '--filename', tarballPath, '--ignore-scripts', '--quiet'],
        { cwd: pkgDir, stdio: 'inherit' },
      );
      assert.ok(existsSync(tarballPath), `Packed tarball missing: ${tarballPath}`);

      const pkgExtractDir = join(inspectDir, dir);
      mkdirSync(pkgExtractDir, { recursive: true });
      execFileSync('tar', ['-xzf', tarballPath, '-C', pkgExtractDir], { stdio: 'inherit' });

      const extractedPkgDir = join(pkgExtractDir, 'package');
      const packedPkgJson = JSON.parse(readFileSync(join(extractedPkgDir, 'package.json'), 'utf8'));

      assertNoWorkspaceOrCatalogLeaks(packedPkgJson.name, packedPkgJson);
      assertTarballTargetsExist(packedPkgJson.name, packedPkgJson, extractedPkgDir);
      await verifyExtractedSpecialPackages(dir, extractedPkgDir);

      packedByName.set(packedPkgJson.name, tarballPath);
      packedByDir.set(dir, { name: packedPkgJson.name, tarballPath });
      console.log(`[verify-node] Tarball OK: ${packedPkgJson.name}@${packedPkgJson.version}`);
    }

    // 2. Build isolated Node consumer project installing the 7 server/shared tarballs + NestJS 12.7.2
    const dependencies = {
      '@nestjs/common': NESTJS_VERSION,
      '@nestjs/core': NESTJS_VERSION,
      '@nestjs/platform-express': NESTJS_VERSION,
      'reflect-metadata': '^0.2.2',
      rxjs: '^7.8.2',
    };
    const overrides = {};

    for (const dir of SERVER_SHARED_PACKAGES) {
      const { name, tarballPath } = packedByDir.get(dir);
      const fileRef = `file:${tarballPath}`;
      dependencies[name] = fileRef;
      overrides[name] = fileRef;
    }

    writeFileSync(
      join(consumerDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'meet-sdk-node26-clean-consumer',
          private: true,
          type: 'module',
          dependencies,
          overrides,
        },
        null,
        2,
      )}\n`,
    );

    const cleanEnv = {
      ...process.env,
      NODE_OPTIONS: '',
    };

    console.log('[verify-node] Installing 7 server/shared tarballs + NestJS 12.7.2 via npm ...');
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: consumerDir,
      env: cleanEnv,
      stdio: 'inherit',
    });

    // 3. Run the clean Node 26 consumer verification script (zero Bun, zero TS loader)
    const verifyScriptPath = join(consumerDir, 'verify-consumer.mjs');
    writeFileSync(verifyScriptPath, buildConsumerTestSource());

    console.log('[verify-node] Executing plain ESM consumer verification under Node ...');
    execFileSync(process.execPath, [verifyScriptPath], {
      cwd: consumerDir,
      env: cleanEnv,
      stdio: 'inherit',
    });

    console.log(
      `[verify-node] ALL CHECKS PASSED on Node ${process.version} + NestJS ${NESTJS_VERSION}!`,
    );
  } finally {
    if (!keepTmp) {
      rmSync(workDir, { recursive: true, force: true });
    } else {
      console.log(`[verify-node] Preserved temp directory: ${workDir}`);
    }
  }
}

await main();
