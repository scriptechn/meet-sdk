import type { MediaStreamLike, MediaTrackLike } from '@scriptechn/meet-client-core';

export const RNNOISE_WORKLET_PROCESSOR_NAME = 'meet-rnnoise-processor';

export interface WebAudioProcessorHandle {
  /** Processed MediaStream (or original raw stream when degraded to native constraints). */
  readonly stream: MediaStreamLike;
  /** `true` when the AudioWorklet RNNoise pipeline is active; `false` on native-constraint fallback. */
  readonly workletActive: boolean;
  /** Instantly enables or bypasses AI noise suppression without replacing the MediaStreamTrack. */
  setEnabled(enabled: boolean): Promise<void> | void;
  /** Releases AudioContext, worklet WASM allocations, and underlying raw microphone tracks. */
  destroy(): Promise<void> | void;
}

export type WebAudioProcessorFactory = (
  rawStream: MediaStreamLike,
  options: { readonly enabled: boolean },
) => Promise<WebAudioProcessorHandle> | WebAudioProcessorHandle;

export interface RnnoiseAudioProcessorOptions {
  /** Initial noise suppression toggle state (default: `true`). */
  readonly enabled?: boolean;
  /** Optional custom loader for RNNoise WASM bytes (useful for testing or custom builds). */
  readonly loadWasmBytes?: () => Promise<Uint8Array>;
}

/**
 * Self-contained AudioWorkletProcessor script loaded via an inline Blob URL so host bundlers
 * (Vite, Webpack, Next.js) require zero static asset copying or worker configuration.
 *
 * Buffers arbitrary WebAudio render quanta (typically 128 samples) into 480-sample (10 ms @ 48 kHz)
 * RNNoise frames and supports instantaneous, glitch-free bypass toggling via `port.postMessage`.
 */
export const RNNOISE_WORKLET_SOURCE = `
class MeetRnnoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this._enabled = opts.enabled !== false;
    this._destroyed = false;
    this._ready = false;
    this._exports = null;
    this._mem = null;
    this._state = 0;
    this._inPtr = 0;
    this._outPtr = 0;
    this._frameSize = 480;

    // Power-of-two circular FIFOs (capacity 4096 samples ~= 85 ms @ 48 kHz)
    this._cap = 4096;
    this._mask = 4095;
    this._inRing = new Float32Array(this._cap);
    this._inHead = 0;
    this._inTail = 0;
    this._inCount = 0;
    this._outRing = new Float32Array(this._cap);
    this._outHead = 0;
    this._outTail = 0;
    this._outCount = 0;

    this.port.onmessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'init' && msg.wasmBytes) {
        void this._initWasm(msg.wasmBytes);
      } else if (msg.type === 'set-enabled') {
        const next = Boolean(msg.enabled);
        if (next !== this._enabled) {
          this._enabled = next;
          this._resetBuffers();
        }
      } else if (msg.type === 'destroy') {
        this._destroyed = true;
        this._cleanupWasm();
      }
    };
  }

  _resetBuffers() {
    this._inHead = 0;
    this._inTail = 0;
    this._inCount = 0;
    this._outHead = 0;
    this._outTail = 0;
    this._outCount = 0;
  }

  async _initWasm(wasmBytes) {
    try {
      let mem = null;
      const imports = {
        env: {
          __assert_fail: () => {
            throw new Error('RNNoise assertion failed');
          },
          emscripten_resize_heap: (requestedSize) => {
            if (!mem) return 0;
            const currentSize = mem.buffer.byteLength;
            if (requestedSize <= currentSize) return 1;
            const deltaPages = Math.ceil((requestedSize - currentSize) / 65536);
            try {
              mem.grow(deltaPages);
              return 1;
            } catch {
              return 0;
            }
          },
        },
        wasi_snapshot_preview1: {
          fd_write: () => 0,
        },
      };

      const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
      const instantiated = await WebAssembly.instantiate(bytes, imports);
      const instance = instantiated.instance || instantiated;
      if (this._destroyed) return;

      const exp = instance.exports;
      mem = exp.memory;
      if (typeof exp.emscripten_stack_init === 'function') {
        exp.emscripten_stack_init();
      }
      if (typeof exp.__wasm_call_ctors === 'function') {
        exp.__wasm_call_ctors();
      }

      const frameSize =
        typeof exp.rnnoise_get_frame_size === 'function' ? exp.rnnoise_get_frame_size() : 480;
      const state = exp.rnnoise_create(0);
      const inPtr = exp.malloc(frameSize * 4);
      const outPtr = exp.malloc(frameSize * 4);

      if (!state || !inPtr || !outPtr) {
        if (state) exp.rnnoise_destroy(state);
        if (inPtr) exp.free(inPtr);
        if (outPtr) exp.free(outPtr);
        this.port.postMessage({ type: 'error', message: 'Failed to allocate RNNoise buffers' });
        return;
      }

      this._exports = exp;
      this._mem = mem;
      this._frameSize = frameSize;
      this._state = state;
      this._inPtr = inPtr;
      this._outPtr = outPtr;
      this._resetBuffers();
      this._ready = true;
      this.port.postMessage({ type: 'ready', frameSize });
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err) });
    }
  }

  _cleanupWasm() {
    this._ready = false;
    if (this._exports) {
      try {
        if (this._state) this._exports.rnnoise_destroy(this._state);
        if (this._inPtr) this._exports.free(this._inPtr);
        if (this._outPtr) this._exports.free(this._outPtr);
      } catch {
        // Ignore WASM teardown errors
      }
    }
    this._exports = null;
    this._mem = null;
    this._state = 0;
    this._inPtr = 0;
    this._outPtr = 0;
  }

  process(inputs, outputs) {
    if (this._destroyed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) return true;

    const inCh = input[0];
    const outCh = output[0];
    if (!inCh || !outCh) return true;

    // Instant, zero-latency passthrough when disabled or while WASM finishes async init
    if (!this._enabled || !this._ready) {
      for (let ch = 0; ch < output.length; ch += 1) {
        const src = input[ch] || inCh;
        output[ch].set(src);
      }
      return true;
    }

    const cap = this._cap;
    const mask = this._mask;
    const frameSize = this._frameSize;

    for (let i = 0; i < inCh.length; i += 1) {
      this._inRing[this._inTail] = inCh[i];
      this._inTail = (this._inTail + 1) & mask;
    }
    this._inCount += inCh.length;
    if (this._inCount > cap) {
      const drop = this._inCount - cap;
      this._inHead = (this._inHead + drop) & mask;
      this._inCount = cap;
    }

    while (this._inCount >= frameSize) {
      // Recreate views against live memory buffer in case WASM heap grew
      const inView = new Float32Array(this._mem.buffer, this._inPtr, frameSize);
      for (let i = 0; i < frameSize; i += 1) {
        inView[i] = this._inRing[this._inHead] * 32768;
        this._inHead = (this._inHead + 1) & mask;
      }
      this._inCount -= frameSize;

      this._exports.rnnoise_process_frame(this._state, this._outPtr, this._inPtr);

      const outView = new Float32Array(this._mem.buffer, this._outPtr, frameSize);
      for (let i = 0; i < frameSize; i += 1) {
        let sample = outView[i] / 32768;
        if (sample > 1) sample = 1;
        else if (sample < -1) sample = -1;
        this._outRing[this._outTail] = sample;
        this._outTail = (this._outTail + 1) & mask;
      }
      this._outCount += frameSize;
      if (this._outCount > cap) {
        const drop = this._outCount - cap;
        this._outHead = (this._outHead + drop) & mask;
        this._outCount = cap;
      }
    }

    if (this._outCount >= outCh.length) {
      for (let i = 0; i < outCh.length; i += 1) {
        outCh[i] = this._outRing[this._outHead];
        this._outHead = (this._outHead + 1) & mask;
      }
      this._outCount -= outCh.length;
      for (let ch = 1; ch < output.length; ch += 1) {
        output[ch].set(outCh);
      }
    }

    return true;
  }
}

try {
  registerProcessor(${JSON.stringify(RNNOISE_WORKLET_PROCESSOR_NAME)}, MeetRnnoiseProcessor);
} catch {
  // Already registered on this AudioWorkletGlobalScope
}
`;

interface ApplyConstraintsTrackLike extends MediaTrackLike {
  applyConstraints?(constraints?: MediaTrackConstraints): Promise<void>;
  getSettings?(): MediaTrackSettings;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

type AudioContextCtor = new (contextOptions?: AudioContextOptions) => AudioContext;

function getAudioContextConstructor(): AudioContextCtor | undefined {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

/** Checks whether WebAudio `AudioWorklet` + Blob URLs + WebAssembly are available. */
export function isAudioWorkletNoiseSuppressionSupported(): boolean {
  return (
    typeof getAudioContextConstructor() === 'function' &&
    typeof AudioWorkletNode === 'function' &&
    typeof Blob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof WebAssembly === 'object'
  );
}

async function safeApplyConstraints(
  track: MediaTrackLike | undefined | null,
  constraints: MediaTrackConstraints,
): Promise<void> {
  const apply = (track as ApplyConstraintsTrackLike | null | undefined)?.applyConstraints;
  if (typeof apply !== 'function') return;
  try {
    await apply.call(track, constraints);
  } catch {
    // Ignore unsupported constraint rejections across browser engines
  }
}

let cachedWasmBytesPromise: Promise<Uint8Array> | null = null;

/**
 * Lazily imports `@shiguredo/rnnoise-wasm` once and extracts the compiled RNNoise WASM bytes
 * so they can be transferred zero-copy into any `AudioWorkletProcessor`.
 */
export function loadRnnoiseWasmBytes(): Promise<Uint8Array> {
  if (cachedWasmBytesPromise) return cachedWasmBytesPromise;

  const task = (async (): Promise<Uint8Array> => {
    const mod = await import('@shiguredo/rnnoise-wasm');
    const originalInstantiate = WebAssembly.instantiate.bind(WebAssembly);
    let capturedBytes: Uint8Array | null = null;

    const patchedInstantiate = async (
      bufferSource: BufferSource | WebAssembly.Module,
      importObject?: WebAssembly.Imports,
    ) => {
      const result = await originalInstantiate(bufferSource as BufferSource, importObject);
      const resObj = result as unknown as { instance?: WebAssembly.Instance };
      const instance = resObj.instance ?? (result as unknown as WebAssembly.Instance);
      if (
        !capturedBytes &&
        instance?.exports &&
        'rnnoise_process_frame' in instance.exports
      ) {
        if (bufferSource instanceof Uint8Array) {
          capturedBytes = bufferSource.slice();
        } else if (bufferSource instanceof ArrayBuffer) {
          capturedBytes = new Uint8Array(bufferSource.slice(0));
        } else if (ArrayBuffer.isView(bufferSource)) {
          capturedBytes = new Uint8Array(
            bufferSource.buffer.slice(
              bufferSource.byteOffset,
              bufferSource.byteOffset + bufferSource.byteLength,
            ),
          );
        }
      }
      return result;
    };

    (WebAssembly as { instantiate: unknown }).instantiate = patchedInstantiate;
    try {
      await mod.Rnnoise.load();
    } finally {
      (WebAssembly as { instantiate: unknown }).instantiate = originalInstantiate;
    }

    if (!capturedBytes) {
      throw new Error('Failed to load RNNoise WASM binary');
    }
    return capturedBytes;
  })();

  cachedWasmBytesPromise = task.catch((err) => {
    cachedWasmBytesPromise = null;
    throw err;
  });

  return cachedWasmBytesPromise;
}

function createNativeFallbackHandle(
  rawStream: MediaStreamLike,
  rawAudioTrack: MediaTrackLike,
  initialEnabled: boolean,
): Promise<WebAudioProcessorHandle> {
  return safeApplyConstraints(rawAudioTrack, { noiseSuppression: initialEnabled }).then(() => ({
    stream: rawStream,
    workletActive: false,
    async setEnabled(enabled: boolean): Promise<void> {
      await safeApplyConstraints(rawAudioTrack, { noiseSuppression: enabled });
    },
    destroy(): void {
      // Raw stream tracks are owned directly by the caller in passthrough mode
    },
  }));
}

function buildWorkletRawConstraints(aiEnabled: boolean): MediaTrackConstraints {
  // Disable browser DSP noiseSuppression while RNNoise is active to avoid double-processing speech;
  // restore browser noiseSuppression when AI noise suppression is bypassed.
  return {
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: !aiEnabled,
  };
}

/**
 * Runs a raw microphone `MediaStream` through an inline Blob URL `AudioWorklet` running RNNoise WASM:
 * `AudioContext (48 kHz) -> MediaStreamAudioSourceNode -> RNNoise AudioWorkletNode -> MediaStreamAudioDestinationNode`.
 *
 * Gracefully degrades to native `track.applyConstraints({ noiseSuppression })` when `AudioContext`,
 * `AudioWorklet`, or WebAssembly is unavailable (SSR, headless tests, unsupported browsers).
 */
export async function createRnnoiseAudioProcessor(
  rawStream: MediaStreamLike,
  options: RnnoiseAudioProcessorOptions = {},
): Promise<WebAudioProcessorHandle> {
  const initialEnabled = options.enabled ?? true;
  const rawAudioTrack = rawStream.getAudioTracks()[0];

  if (!rawAudioTrack) {
    return {
      stream: rawStream,
      workletActive: false,
      setEnabled() {},
      destroy() {},
    };
  }

  if (!isAudioWorkletNoiseSuppressionSupported()) {
    return createNativeFallbackHandle(rawStream, rawAudioTrack, initialEnabled);
  }

  const AudioCtx = getAudioContextConstructor()!;
  let audioContext: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;

  try {
    const wasmBytes = await (options.loadWasmBytes ?? loadRnnoiseWasmBytes)();

    try {
      audioContext = new AudioCtx({ sampleRate: 48000 });
    } catch {
      audioContext = new AudioCtx();
    }

    if (!audioContext.audioWorklet || typeof audioContext.audioWorklet.addModule !== 'function') {
      await audioContext.close().catch(() => {});
      return createNativeFallbackHandle(rawStream, rawAudioTrack, initialEnabled);
    }

    const workletBlob = new Blob([RNNOISE_WORKLET_SOURCE], { type: 'application/javascript' });
    const workletUrl = URL.createObjectURL(workletBlob);
    try {
      await audioContext.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }

    const audioOnlyInput =
      typeof MediaStream === 'function'
        ? new MediaStream([rawAudioTrack as unknown as MediaStreamTrack])
        : (rawStream as unknown as MediaStream);

    sourceNode = audioContext.createMediaStreamSource(audioOnlyInput);
    workletNode = new AudioWorkletNode(audioContext, RNNOISE_WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { enabled: initialEnabled },
    });
    const destinationNode = audioContext.createMediaStreamDestination();

    sourceNode.connect(workletNode);
    workletNode.connect(destinationNode);

    const wasmCopy = wasmBytes.slice();
    workletNode.port.postMessage({ type: 'init', wasmBytes: wasmCopy }, [wasmCopy.buffer]);

    if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
      void audioContext.resume().catch(() => {});
    }

    await safeApplyConstraints(rawAudioTrack, buildWorkletRawConstraints(initialEnabled));

    const processedAudioTrack = destinationNode.stream.getAudioTracks()[0];
    if (!processedAudioTrack) {
      throw new Error('AudioWorklet destination did not expose an audio track');
    }

    let destroyed = false;
    const rawTyped = rawAudioTrack as ApplyConstraintsTrackLike;

    const destroy = async (): Promise<void> => {
      if (destroyed) return;
      destroyed = true;
      rawTyped.removeEventListener?.('ended', onRawTrackEnded);
      try {
        workletNode?.port.postMessage({ type: 'destroy' });
      } catch {
        // Ignore postMessage errors on closed port
      }
      try {
        sourceNode?.disconnect();
        workletNode?.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      for (const track of rawStream.getAudioTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      if (audioContext && audioContext.state !== 'closed') {
        await audioContext.close().catch(() => {});
      }
    };

    const onRawTrackEnded = () => {
      try {
        processedAudioTrack.stop();
      } catch {
        // Ignore stop errors
      }
      void destroy();
    };
    rawTyped.addEventListener?.('ended', onRawTrackEnded);

    // Ensure stopping the synthetic WebAudio output track also stops the physical microphone & closes AudioContext
    const originalStop = processedAudioTrack.stop.bind(processedAudioTrack);
    try {
      processedAudioTrack.stop = () => {
        originalStop();
        void destroy();
      };
    } catch {
      // Non-writable track.stop in locked runtimes
    }

    // Preserve physical microphone settings (such as deviceId) on the processed track when possible
    if (typeof rawTyped.getSettings === 'function') {
      const originalGetSettings = processedAudioTrack.getSettings?.bind(processedAudioTrack);
      try {
        processedAudioTrack.getSettings = () => ({
          ...(originalGetSettings ? originalGetSettings() : {}),
          ...rawTyped.getSettings!(),
        });
      } catch {
        // Non-writable getSettings
      }
    }

    const videoTracks = rawStream.getVideoTracks();
    const outputStream: MediaStreamLike =
      videoTracks.length > 0 && typeof MediaStream === 'function'
        ? (new MediaStream([
            processedAudioTrack,
            ...(videoTracks as unknown as MediaStreamTrack[]),
          ]) as unknown as MediaStreamLike)
        : (destinationNode.stream as unknown as MediaStreamLike);

    return {
      stream: outputStream,
      workletActive: true,
      async setEnabled(enabled: boolean): Promise<void> {
        if (destroyed) return;
        try {
          workletNode?.port.postMessage({ type: 'set-enabled', enabled });
        } catch {
          // Ignore postMessage errors
        }
        await safeApplyConstraints(rawAudioTrack, buildWorkletRawConstraints(enabled));
      },
      destroy,
    };
  } catch {
    try {
      sourceNode?.disconnect();
      workletNode?.disconnect();
    } catch {
      // Ignore partial teardown errors
    }
    if (audioContext && audioContext.state !== 'closed') {
      await audioContext.close().catch(() => {});
    }
    return createNativeFallbackHandle(rawStream, rawAudioTrack, initialEnabled);
  }
}
