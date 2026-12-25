// Companion Web Audio decoder using the bundled libav WASM build.
// Keeps native <video> hardware decoding while decoding unsupported audio
// tracks (AC-3, E-AC-3, DTS, TrueHD) without requiring WebCodecs or HTTPS.

type LibavStream = {
  index: number;
  codec_type: number;
  codec_id: number;
  codecpar: number;
  time_base_num?: number;
  time_base_den?: number;
};

type LibavPacket = {
  data: Uint8Array;
  pts: number;
  ptshi?: number;
  stream_index: number;
};

type LibavFrame = {
  data: unknown;
  format: number;
  channels?: number;
  ch_layout_nb_channels?: number;
  sample_rate?: number;
  nb_samples?: number;
};

type LibavRuntime = {
  AVMEDIA_TYPE_AUDIO: number;
  AVERROR_EOF: number;
  EAGAIN: number;
  AVSEEK_FLAG_BACKWARD?: number;
  AV_LOG_QUIET?: number;
  av_log_set_level?: (level: number) => Promise<void>;
  mkblockreaderdev: (name: string, size: number) => Promise<void>;
  unlinkreadaheadfile: (name: string) => Promise<void>;
  ff_block_reader_dev_send: (
    name: string,
    pos: number,
    data: Uint8Array | null,
    opts?: { errorCode?: number; error?: unknown },
  ) => Promise<void>;
  onblockread?: (filename: string, pos: number, length: number) => void;
  av_packet_alloc: () => Promise<number>;
  av_packet_free?: (pkt: number) => Promise<void>;
  ff_init_demuxer_file: (name: string) => Promise<[number, LibavStream[]]>;
  ff_init_decoder: (
    codecId: number,
    opts?: { codecpar?: number },
  ) => Promise<[unknown, number, number, number]>;
  ff_free_decoder?: (c: number, pkt: number, frame: number) => Promise<void>;
  ff_read_frame_multi: (
    fmtCtx: number,
    pkt: number,
    opts?: { limit?: number },
  ) => Promise<[number, Record<number, LibavPacket[]>]>;
  ff_decode_multi: (
    c: number,
    pkt: number,
    frame: number,
    pkts: LibavPacket[],
    opts?: { fin?: boolean; ignoreErrors?: boolean },
  ) => Promise<LibavFrame[]>;
  av_seek_frame: (
    fmtCtx: number,
    streamIndex: number,
    tsLo: number,
    tsHi: number,
    flags: number,
  ) => Promise<number>;
  avcodec_flush_buffers?: (c: number) => Promise<void>;
  avformat_close_input_js: (fmtCtx: number) => Promise<void>;
  f64toi64?: (val: number) => [number, number];
};

export type AudioEngine = {
  setAudioTrack: (index: number) => Promise<void>;
  destroy: () => Promise<void>;
};

const MIN_READ = 256 * 1024;
const MAX_READ = 1024 * 1024;
const CACHE_BUDGET = 8 * 1024 * 1024;

const AV_SAMPLE_FMT_U8 = 0;
const AV_SAMPLE_FMT_S16 = 1;
const AV_SAMPLE_FMT_S32 = 2;
const AV_SAMPLE_FMT_FLT = 3;
const AV_SAMPLE_FMT_U8P = 5;
const AV_SAMPLE_FMT_S16P = 6;
const AV_SAMPLE_FMT_S32P = 7;
const AV_SAMPLE_FMT_FLTP = 8;

let libavPromise: Promise<LibavRuntime> | undefined;
let previousCleanup: Promise<void> = Promise.resolve();
let sessionCounter = 0;

async function loadAudioLibav(): Promise<LibavRuntime> {
  if (!libavPromise) {
    libavPromise = (async () => {
      const root = new URL(
        `${import.meta.env.BASE_URL}format-codecs/avbridge`,
        document.baseURI,
      ).href.replace(/\/$/, '');
      const variantUrl = `${root}/libav-avbridge.js`;
      const head = await fetch(variantUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        cache: 'no-store',
      });
      if (!head.ok && head.status !== 206) {
        throw new Error(`Audio decoder assets unavailable (HTTP ${head.status}).`);
      }
      await head.arrayBuffer().catch(() => {});
      const mod = (await import(/* @vite-ignore */ variantUrl)) as {
        LibAV?: (opts?: Record<string, unknown>) => Promise<LibavRuntime>;
      };
      if (typeof mod.LibAV !== 'function') {
        throw new Error('Audio decoder module did not export LibAV.');
      }
      const instance = await mod.LibAV({
        base: root,
        nothreads: true,
        yesthreads: false,
      });
      await instance.av_log_set_level?.(instance.AV_LOG_QUIET ?? -8).catch(() => {});
      return instance;
    })().catch((error) => {
      libavPromise = undefined;
      throw error;
    });
  }
  return libavPromise;
}

function packetPtsSec(
  pkt: Pick<LibavPacket, 'pts' | 'ptshi'>,
  timeBase: [number, number] | undefined,
): number | null {
  const lo = pkt.pts ?? 0;
  const hi = pkt.ptshi ?? 0;
  if ((hi === -2147483648 && lo === 0) || !Number.isFinite(lo)) return null;
  const tb = timeBase ?? [1, 1_000_000];
  if (!tb[0] || !tb[1]) return null;
  const sec = ((hi * 0x100000000 + lo) * tb[0]) / tb[1];
  return Number.isFinite(sec) ? sec : null;
}

function ensurePlanes(data: unknown, channels: number): unknown[] {
  if (Array.isArray(data)) return data;
  const arr = data as { length: number; subarray?: (a: number, b: number) => unknown };
  const perChannel = Math.floor(arr.length / channels);
  const planes: unknown[] = [];
  for (let ch = 0; ch < channels; ch++) {
    planes.push(arr.subarray ? arr.subarray(ch * perChannel, (ch + 1) * perChannel) : arr);
  }
  return planes;
}

function asFloat32(x: unknown): Float32Array {
  if (x instanceof Float32Array) return x;
  const ta = x as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
  return new Float32Array(ta.buffer, ta.byteOffset, ta.byteLength / 4);
}
function asInt16(x: unknown): Int16Array {
  if (x instanceof Int16Array) return x;
  const ta = x as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
  return new Int16Array(ta.buffer, ta.byteOffset, ta.byteLength / 2);
}
function asInt32(x: unknown): Int32Array {
  if (x instanceof Int32Array) return x;
  const ta = x as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
  return new Int32Array(ta.buffer, ta.byteOffset, ta.byteLength / 4);
}
function asUint8(x: unknown): Uint8Array {
  if (x instanceof Uint8Array) return x;
  const ta = x as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
  return new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength);
}

function frameToAudioBuffer(ctx: AudioContext, frame: LibavFrame): AudioBuffer | null {
  const channels = frame.channels ?? frame.ch_layout_nb_channels ?? 1;
  const sampleRate = frame.sample_rate ?? 48000;
  const nbSamples = frame.nb_samples ?? 0;
  if (nbSamples <= 0 || channels <= 0) return null;

  const buffer = ctx.createBuffer(channels, nbSamples, sampleRate);
  switch (frame.format) {
    case AV_SAMPLE_FMT_FLTP: {
      const planes = ensurePlanes(frame.data, channels);
      for (let ch = 0; ch < channels; ch++) {
        const src = asFloat32(planes[ch]);
        buffer.getChannelData(ch).set(src.subarray(0, nbSamples));
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_FLT: {
      const flat = asFloat32(frame.data);
      for (let ch = 0; ch < channels; ch++) {
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = flat[i * channels + ch];
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_S16P: {
      const planes = ensurePlanes(frame.data, channels);
      for (let ch = 0; ch < channels; ch++) {
        const src = asInt16(planes[ch]);
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = src[i] / 32768;
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_S16: {
      const flat = asInt16(frame.data);
      for (let ch = 0; ch < channels; ch++) {
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = flat[i * channels + ch] / 32768;
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_S32P: {
      const planes = ensurePlanes(frame.data, channels);
      for (let ch = 0; ch < channels; ch++) {
        const src = asInt32(planes[ch]);
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = src[i] / 2147483648;
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_S32: {
      const flat = asInt32(frame.data);
      for (let ch = 0; ch < channels; ch++) {
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = flat[i * channels + ch] / 2147483648;
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_U8P: {
      const planes = ensurePlanes(frame.data, channels);
      for (let ch = 0; ch < channels; ch++) {
        const src = asUint8(planes[ch]);
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = (src[i] - 128) / 128;
      }
      return buffer;
    }
    case AV_SAMPLE_FMT_U8: {
      const flat = asUint8(frame.data);
      for (let ch = 0; ch < channels; ch++) {
        const dst = buffer.getChannelData(ch);
        for (let i = 0; i < nbSamples; i++) dst[i] = (flat[i * channels + ch] - 128) / 128;
      }
      return buffer;
    }
    default:
      return null;
  }
}

async function attachHttpReader(
  libav: LibavRuntime,
  filename: string,
  url: string,
  signal: AbortSignal,
) {
  const pending = new Set<AbortController>();
  let detached = false;

  async function rangeFetch(start: number, end: number): Promise<Response> {
    const req = new AbortController();
    const abort = () => req.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted || detached) req.abort();
    pending.add(req);
    try {
      return await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        credentials: 'include',
        signal: req.signal,
      });
    } finally {
      pending.delete(req);
      signal.removeEventListener('abort', abort);
    }
  }

  const probe = await rangeFetch(0, 0);
  if (probe.status !== 206) {
    await probe.body?.cancel().catch(() => {});
    throw new Error(`HTTP Range requests not supported (status ${probe.status}).`);
  }
  const contentRange = probe.headers.get('content-range') ?? '';
  const match = /\/(\d+)$/.exec(contentRange);
  await probe.arrayBuffer().catch(() => {});
  const size = match ? Number(match[1]) : NaN;
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('Could not determine media size for audio decoding.');
  }

  const cache = new Map<number, Uint8Array>();
  let cacheBytes = 0;
  let queue: Promise<void> = Promise.resolve();

  function lookupCache(pos: number, length: number): Uint8Array | null {
    for (const [start, chunk] of cache) {
      if (pos >= start && pos + length <= start + chunk.byteLength) {
        cache.delete(start);
        cache.set(start, chunk);
        const offset = pos - start;
        return chunk.subarray(offset, offset + length);
      }
    }
    return null;
  }

  function storeCache(start: number, chunk: Uint8Array) {
    if (chunk.byteLength > CACHE_BUDGET) return;
    const existing = cache.get(start);
    if (existing) {
      cacheBytes -= existing.byteLength;
      cache.delete(start);
    }
    cache.set(start, chunk);
    cacheBytes += chunk.byteLength;
    while (cacheBytes > CACHE_BUDGET && cache.size > 1) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const dropped = cache.get(oldest);
      cache.delete(oldest);
      if (dropped) cacheBytes -= dropped.byteLength;
    }
  }

  async function serve(pos: number, length: number) {
    if (detached || signal.aborted) return;
    if (pos >= size) {
      await libav.ff_block_reader_dev_send(filename, pos, new Uint8Array(0));
      return;
    }
    const want = Math.min(length, size - pos);
    const hit = lookupCache(pos, want);
    if (hit) {
      await libav.ff_block_reader_dev_send(filename, pos, hit.slice());
      return;
    }
    const readLen = Math.min(size - pos, Math.max(MIN_READ, Math.min(MAX_READ, want * 2)));
    const end = pos + readLen - 1;
    try {
      const response = await rangeFetch(pos, end);
      if (response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`HTTP Range read failed (status ${response.status}).`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (detached || signal.aborted) return;
      storeCache(pos, bytes);
      const slice = bytes.subarray(0, Math.min(want, bytes.byteLength)).slice();
      await libav.ff_block_reader_dev_send(filename, pos, slice);
    } catch (error) {
      if (detached || signal.aborted) return;
      await libav.ff_block_reader_dev_send(filename, pos, null, { error }).catch(() => {});
    }
  }

  await libav.mkblockreaderdev(filename, size);
  libav.onblockread = (name, pos, length) => {
    if (name !== filename || detached) return;
    queue = queue.then(() => serve(pos, length));
  };

  return {
    async detach() {
      detached = true;
      libav.onblockread = undefined;
      for (const req of pending) req.abort();
      pending.clear();
      await queue.catch(() => {});
      await libav.unlinkreadaheadfile(filename).catch(() => {});
      cache.clear();
      cacheBytes = 0;
    },
  };
}

export async function attachAudioEngine(
  video: HTMLVideoElement,
  source: string,
  initialTrackIndex: number,
  signal: AbortSignal,
  muteNativeVideo: boolean,
): Promise<AudioEngine> {
  const previous = previousCleanup;
  let release!: () => void;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  previousCleanup = previous.then(() => finished);
  await previous;
  if (signal.aborted) {
    release();
    throw new DOMException('Playback cancelled', 'AbortError');
  }

  const AudioContextCtor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextCtor) {
    release();
    throw new Error('Web Audio is not available in this browser.');
  }

  let disposed = false;
  let cleanup: Promise<void> | undefined;
  let libav: LibavRuntime | undefined;
  let reader: Awaited<ReturnType<typeof attachHttpReader>> | undefined;
  let readPkt: number | undefined;
  let fmtCtx: number | undefined;
  let audioDec: { c: number; pkt: number; frame: number } | null = null;
  let ctx: AudioContext | undefined;
  let gain: GainNode | undefined;
  let pumpToken = 0;
  let pumpRunning: Promise<void> | null = null;
  const listeners: Array<() => void> = [];

  function on<K extends keyof HTMLMediaElementEventMap>(
    target: HTMLVideoElement,
    event: K,
    handler: () => void,
  ) {
    target.addEventListener(event, handler);
    listeners.push(() => target.removeEventListener(event, handler));
  }

  async function destroy(): Promise<void> {
    if (disposed) return cleanup ?? Promise.resolve();
    disposed = true;
    pumpToken++;
    for (const remove of listeners.splice(0)) remove();
    signal.removeEventListener('abort', onAbort);
    cleanup ??= (async () => {
      try {
        await pumpRunning?.catch(() => {});
        try {
          gain?.disconnect();
        } catch {
          // Ignore disconnect errors during teardown.
        }
        if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => {});
        if (libav) {
          if (audioDec) {
            await libav.ff_free_decoder?.(audioDec.c, audioDec.pkt, audioDec.frame).catch(() => {});
            audioDec = null;
          }
          if (readPkt !== undefined) {
            await libav.av_packet_free?.(readPkt).catch(() => {});
            readPkt = undefined;
          }
          if (fmtCtx !== undefined) {
            await libav.avformat_close_input_js(fmtCtx).catch(() => {});
            fmtCtx = undefined;
          }
        }
        await reader?.detach().catch(() => {});
      } finally {
        release();
      }
    })();
    return cleanup;
  }

  const onAbort = () => {
    void destroy();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    libav = await loadAudioLibav();
    if (disposed || signal.aborted) throw new DOMException('Playback cancelled', 'AbortError');

    const filename = `drift-audio-${++sessionCounter}.mkv`;
    reader = await attachHttpReader(libav, filename, source, signal);
    if (disposed || signal.aborted) throw new DOMException('Playback cancelled', 'AbortError');

    readPkt = await libav.av_packet_alloc();
    const [openedFmtCtx, streams] = await libav.ff_init_demuxer_file(filename);
    fmtCtx = openedFmtCtx;
    if (disposed || signal.aborted) throw new DOMException('Playback cancelled', 'AbortError');

    const audioStreams = streams.filter((s) => s.codec_type === libav!.AVMEDIA_TYPE_AUDIO);
    if (!audioStreams.length) throw new Error('No audio tracks found in this video.');

    let activeStream = audioStreams[initialTrackIndex] ?? audioStreams[0];
    let audioTimeBase: [number, number] | undefined;

    async function initDecoderFor(stream: LibavStream) {
      if (!libav) return;
      if (audioDec) {
        await libav.ff_free_decoder?.(audioDec.c, audioDec.pkt, audioDec.frame).catch(() => {});
        audioDec = null;
      }
      const [, c, pkt, frame] = await libav.ff_init_decoder(stream.codec_id, {
        codecpar: stream.codecpar,
      });
      audioDec = { c, pkt, frame };
      audioTimeBase =
        stream.time_base_num && stream.time_base_den
          ? [stream.time_base_num, stream.time_base_den]
          : undefined;
      activeStream = stream;
    }

    await initDecoderFor(activeStream);
    if (disposed || signal.aborted) throw new DOMException('Playback cancelled', 'AbortError');

    ctx = new AudioContextCtor();
    if (muteNativeVideo) {
      // Routing <video> into a disconnected MediaElementAudioSource silences its
      // native audio output while keeping video.volume and video.muted functional.
      try {
        ctx.createMediaElementSource(video);
      } catch {
        // Ignore if the element already has a media source or cannot be routed.
      }
    }

    function createGain(): GainNode {
      const node = ctx!.createGain();
      node.gain.value = video.muted ? 0 : video.volume;
      return node;
    }

    gain = createGain();
    let playing = false;
    let needsResync = false;
    let anchorMediaTime = video.currentTime || 0;
    let anchorCtxTime = 0;
    let rate = video.playbackRate || 1;
    let nextPtsSec = anchorMediaTime;
    let scheduledUntil = anchorMediaTime;
    type PendingBuffer = { buffer: AudioBuffer; ptsSec: number };
    let pendingBuffers: PendingBuffer[] = [];

    function applyVolume() {
      if (!gain) return;
      gain.gain.value = video.muted ? 0 : video.volume;
    }

    function silence() {
      playing = false;
      pendingBuffers = [];
      try {
        gain?.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      if (ctx && ctx.state !== 'closed') {
        gain = createGain();
      }
    }

    function scheduleBuffer(buffer: AudioBuffer, ptsSec: number) {
      if (!ctx || !gain || disposed) return;
      const durMedia = buffer.duration;
      const endMedia = ptsSec + durMedia;
      if (endMedia > scheduledUntil) scheduledUntil = endMedia;

      if (!playing) {
        if (endMedia >= video.currentTime - 0.05) {
          pendingBuffers.push({ buffer, ptsSec });
        }
        return;
      }

      const ctxStart = anchorCtxTime + (ptsSec - anchorMediaTime) / rate;
      const now = ctx.currentTime;
      const durWall = durMedia / rate;
      if (ctxStart + durWall <= now + 0.005) return;

      const node = ctx.createBufferSource();
      node.buffer = buffer;
      if (rate !== 1) node.playbackRate.value = rate;
      node.connect(gain);
      if (ctxStart < now) {
        const offset = (now - ctxStart) * rate;
        if (offset < buffer.duration) node.start(now, offset);
      } else {
        node.start(ctxStart);
      }
    }

    async function startAudio() {
      if (disposed || !ctx || !gain) return;
      if (video.paused || video.seeking || video.readyState < 2) return;
      rate = video.playbackRate || 1;
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          return;
        }
      }
      if (disposed || video.paused || video.seeking || ctx.state !== 'running') return;
      try {
        gain.connect(ctx.destination);
      } catch {
        // Already connected.
      }
      applyVolume();
      anchorMediaTime = video.currentTime;
      anchorCtxTime = ctx.currentTime + 0.03;
      playing = true;
      const queued = pendingBuffers;
      pendingBuffers = [];
      for (const item of queued) scheduleBuffer(item.buffer, item.ptsSec);
    }

    async function seekDemuxer(timeSec: number) {
      if (!libav || fmtCtx === undefined || disposed) return;
      const token = ++pumpToken;
      await pumpRunning?.catch(() => {});
      if (disposed || token !== pumpToken) return;
      silence();
      const target = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
      nextPtsSec = target;
      scheduledUntil = target;
      try {
        const tsUs = Math.floor(target * 1_000_000);
        const [tsLo, tsHi] = libav.f64toi64
          ? libav.f64toi64(tsUs)
          : [tsUs | 0, Math.floor(tsUs / 0x100000000)];
        await libav.av_seek_frame(fmtCtx, -1, tsLo, tsHi, libav.AVSEEK_FLAG_BACKWARD ?? 0);
      } catch {
        // Continue pumping from current position if seek fails.
      }
      if (audioDec) {
        await libav.avcodec_flush_buffers?.(audioDec.c).catch(() => {});
      }
      if (disposed || token !== pumpToken) return;
      pumpRunning = pumpLoop(token);
      if (!video.paused && !video.seeking && video.readyState >= 2) {
        void startAudio();
      }
    }

    async function pumpLoop(myToken: number): Promise<void> {
      while (
        !disposed &&
        myToken === pumpToken &&
        libav &&
        fmtCtx !== undefined &&
        readPkt !== undefined
      ) {
        let readErr: number;
        let packets: Record<number, LibavPacket[]>;
        try {
          [readErr, packets] = await libav.ff_read_frame_multi(fmtCtx, readPkt, {
            limit: 16 * 1024,
          });
        } catch {
          return;
        }
        if (disposed || myToken !== pumpToken) return;

        const audioPackets = packets[activeStream.index];
        if (audioDec && audioPackets?.length) {
          const pktPts = audioPackets.map((p) => packetPtsSec(p, audioTimeBase));
          const subBatch = 4;
          const allFrames: LibavFrame[] = [];
          for (let i = 0; i < audioPackets.length; i += subBatch) {
            if (disposed || myToken !== pumpToken) return;
            const slice = audioPackets.slice(i, i + subBatch);
            try {
              const frames = await libav.ff_decode_multi(
                audioDec.c,
                audioDec.pkt,
                audioDec.frame,
                slice,
                { ignoreErrors: true },
              );
              allFrames.push(...frames);
            } catch {
              return;
            }
            if (i + subBatch < audioPackets.length) {
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
          }
          if (disposed || myToken !== pumpToken || !ctx) return;
          for (let i = 0; i < allFrames.length; i++) {
            const buffer = frameToAudioBuffer(ctx, allFrames[i]);
            if (!buffer) continue;
            const pts = pktPts[i] ?? nextPtsSec;
            nextPtsSec = pts + buffer.duration;
            scheduleBuffer(buffer, pts);
          }
        }

        while (
          !disposed &&
          myToken === pumpToken &&
          (scheduledUntil - video.currentTime > 2.5 || pendingBuffers.length > 64)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        if (readErr === libav.AVERROR_EOF) {
          if (audioDec && ctx) {
            try {
              const tail = await libav.ff_decode_multi(
                audioDec.c,
                audioDec.pkt,
                audioDec.frame,
                [],
                { fin: true, ignoreErrors: true },
              );
              for (const frame of tail) {
                const buffer = frameToAudioBuffer(ctx, frame);
                if (!buffer) continue;
                const pts = nextPtsSec;
                nextPtsSec = pts + buffer.duration;
                scheduleBuffer(buffer, pts);
              }
            } catch {
              // Ignore EOF flush errors.
            }
          }
          return;
        }
        if (readErr && readErr !== 0 && readErr !== -libav.EAGAIN) return;
      }
    }

    on(video, 'playing', () => {
      if (needsResync) {
        needsResync = false;
        void seekDemuxer(video.currentTime);
      } else {
        void startAudio();
      }
    });
    on(video, 'play', () => {
      if (video.readyState < 2 || video.seeking) return;
      if (needsResync) {
        needsResync = false;
        void seekDemuxer(video.currentTime);
      } else {
        void startAudio();
      }
    });
    on(video, 'pause', () => {
      needsResync = true;
      silence();
      if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
    });
    on(video, 'waiting', () => {
      needsResync = true;
      silence();
      if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
    });
    on(video, 'ended', () => {
      needsResync = true;
      silence();
      if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
    });
    on(video, 'seeking', () => {
      needsResync = false;
      silence();
      if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {});
    });
    on(video, 'seeked', () => {
      needsResync = false;
      void seekDemuxer(video.currentTime);
    });
    on(video, 'volumechange', applyVolume);
    on(video, 'ratechange', () => {
      const nextRate = video.playbackRate || 1;
      if (nextRate === rate) return;
      rate = nextRate;
      if (playing) void seekDemuxer(video.currentTime);
    });
    on(video, 'timeupdate', () => {
      if (!playing || !ctx || ctx.state !== 'running' || video.paused || video.seeking) return;
      const expected = anchorMediaTime + (ctx.currentTime - anchorCtxTime) * rate;
      if (Math.abs(video.currentTime - expected) > 0.25) {
        void seekDemuxer(video.currentTime);
      }
    });

    const unlock = () => {
      if (disposed || !ctx) return;
      if (ctx.state === 'suspended' && !video.paused && !video.seeking) {
        void startAudio();
      }
    };
    window.addEventListener('pointerdown', unlock, { capture: true });
    window.addEventListener('keydown', unlock, { capture: true });
    listeners.push(() => {
      window.removeEventListener('pointerdown', unlock, { capture: true });
      window.removeEventListener('keydown', unlock, { capture: true });
    });

    if (video.currentTime > 0.25) {
      await seekDemuxer(video.currentTime);
    } else {
      pumpToken = 1;
      pumpRunning = pumpLoop(pumpToken);
      if (!video.paused && !video.seeking && video.readyState >= 2) {
        void startAudio();
      }
    }

    return {
      async setAudioTrack(index: number) {
        if (disposed) return;
        const nextStream = audioStreams[index];
        if (!nextStream) throw new Error('The requested audio track could not be found.');
        if (nextStream === activeStream) return;
        const token = ++pumpToken;
        await pumpRunning?.catch(() => {});
        if (disposed || token !== pumpToken) return;
        silence();
        await initDecoderFor(nextStream);
        if (disposed || token !== pumpToken) return;
        await seekDemuxer(video.currentTime);
      },
      destroy,
    };
  } catch (error) {
    await destroy();
    throw error;
  }
}
