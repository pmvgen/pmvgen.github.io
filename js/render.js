// Rendering instead of recording (for computers that can't play the show smoothly): the pictures are encoded one by one
// with the browser's video encoder (WebCodecs), the song is encoded afterwards, and both are put into a WebM file that
// is written here. Nothing of this runs in real time.

export const canRender = () => typeof VideoEncoder === "function" && typeof VideoFrame === "function" && typeof AudioEncoder === "function" && typeof AudioData === "function" && typeof OfflineAudioContext === "function";

// A pause for the page between two pictures (not setTimeout: that is slowed down to one per second in a hidden tab)
export const nextTask = () =>
  new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => resolve();
    c.port2.postMessage(0);
  });

const copyOf = (chunk) => {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return { time: Math.round(chunk.timestamp / 1000), key: chunk.type === "key", data };
};

// ---------- Pictures ----------

const VIDEO_CODECS = [
  ["vp09.00.41.08", "V_VP9"],
  ["vp09.00.51.08", "V_VP9"],
  ["vp8", "V_VP8"],
];

export async function openVideo(width, height, fps, bitrate) {
  let config = null;
  let id = null;
  for (const [codec, name] of VIDEO_CODECS) {
    const c = { codec, width, height, framerate: fps, bitrate: Math.round(bitrate), latencyMode: "quality" };
    const ok = await VideoEncoder.isConfigSupported(c).catch(() => null);
    if (ok && ok.supported) {
      config = c;
      id = name;
      break;
    }
  }
  if (!config) throw new Error("This browser can't encode a video of this size.");
  const chunks = [];
  let failed = null;
  const encoder = new VideoEncoder({ output: (chunk) => chunks.push(copyOf(chunk)), error: (e) => (failed = e) });
  encoder.configure(config);
  const check = () => {
    if (failed) throw new Error("The video encoder stopped: " + (failed.message || failed));
  };
  return {
    id,
    width,
    height,
    fps,
    // Picture number n (from 0), as it is on the canvas now; a key picture every 2 seconds (the file can be searched)
    async add(canvas, n) {
      check();
      const frame = new VideoFrame(canvas, { timestamp: Math.round((n * 1e6) / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: n % (fps * 2) === 0 });
      frame.close();
      while (encoder.encodeQueueSize > 4 && !failed) await nextTask();
      check();
    },
    async finish() {
      check();
      await encoder.flush();
      check();
      encoder.close();
      return chunks;
    },
    abort() {
      if (encoder.state !== "closed") encoder.close();
    },
  };
}

// ---------- The song ----------

const RATE = 48000; // what Opus works with

// The first `seconds` of the song at the chosen volume, as Opus
export async function encodeSong(buffer, seconds, volume) {
  const length = Math.max(1, Math.round(seconds * RATE));
  const ctx = new OfflineAudioContext(2, length, RATE);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = volume;
  src.connect(gain).connect(ctx.destination);
  src.start(0);
  const mixed = await ctx.startRendering();
  const chunks = [];
  let head = null;
  let failed = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const d = meta && meta.decoderConfig && meta.decoderConfig.description;
      if (d && !head) head = new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0));
      chunks.push(copyOf(chunk));
    },
    error: (e) => (failed = e),
  });
  encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 2, bitrate: 192000 });
  const left = mixed.getChannelData(0);
  const right = mixed.getChannelData(1);
  for (let at = 0; at < length && !failed; at += RATE) {
    const n = Math.min(RATE, length - at);
    const data = new Float32Array(n * 2);
    data.set(left.subarray(at, at + n), 0);
    data.set(right.subarray(at, at + n), n);
    const block = new AudioData({ format: "f32-planar", sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((at * 1e6) / RATE), data });
    encoder.encode(block);
    block.close();
    while (encoder.encodeQueueSize > 8 && !failed) await nextTask();
  }
  if (!failed) await encoder.flush();
  if (failed) throw new Error("The sound encoder stopped: " + (failed.message || failed));
  encoder.close();
  return { chunks, head: head || opusHead(2, 312) };
}

// The description Opus needs in the file, if the encoder gives none
function opusHead(channels, preSkip) {
  const b = new Uint8Array(19);
  b.set([79, 112, 117, 115, 72, 101, 97, 100, 1, channels]); // "OpusHead", version 1
  const v = new DataView(b.buffer);
  v.setUint16(10, preSkip, true);
  v.setUint32(12, RATE, true);
  return b;
}

// ---------- The file (WebM = a small part of Matroska) ----------

// An element's id as bytes (the ids are written with their length marker already)
function idBytes(id) {
  const out = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return out;
}
// A number in n bytes, big end first
function be(value, n) {
  const out = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return out;
}
// The length of an element: as few bytes as it needs, the first one marks how many
function sizeBytes(len) {
  let n = 1;
  while (len >= Math.pow(2, 7 * n) - 1) n++;
  const out = be(len, n);
  out[0] |= 1 << (8 - n);
  return out;
}
// An element: id, length, content (a list of byte arrays and of other elements)
function el(id, ...content) {
  const parts = [];
  let len = 0;
  for (const c of content) {
    if (c.parts) {
      c.parts.forEach((p) => parts.push(p));
      len += c.length;
    } else {
      parts.push(c);
      len += c.length;
    }
  }
  const head = Uint8Array.from([...idBytes(id), ...sizeBytes(len)]);
  return { parts: [head, ...parts], length: head.length + len };
}
const uint = (id, v, n) => {
  if (!n) {
    n = 1;
    while (v >= Math.pow(256, n)) n++;
  }
  return el(id, Uint8Array.from(be(v, n)));
};
const float = (id, v) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return el(id, b);
};
const text = (id, s) => el(id, new TextEncoder().encode(s));

const preSkipOf = (head) => (head.length >= 12 ? head[10] + head[11] * 256 : 312);

// video: { id, width, height, fps, chunks }, audio: { chunks, head } or null, seconds: length → a Blob
export function muxWebm(video, audio, seconds) {
  const header = el(0x1a45dfa3, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), text(0x4282, "webm"), uint(0x4287, 4), uint(0x4285, 2));
  const info = el(0x1549a966, uint(0x2ad7b1, 1000000), float(0x4489, seconds * 1000), text(0x4d80, "Stash UI"), text(0x5741, "PMV Generator"));
  const tracks = [
    el(0xae, uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1), uint(0x9c, 0), text(0x86, video.id), uint(0x23e383, Math.round(1e9 / video.fps)), el(0xe0, uint(0xb0, video.width), uint(0xba, video.height))),
  ];
  if (audio) {
    tracks.push(
      el(0xae, uint(0xd7, 2), uint(0x73c5, 2), uint(0x83, 2), uint(0x9c, 0), text(0x86, "A_OPUS"), el(0x63a2, audio.head), uint(0x56aa, Math.round((preSkipOf(audio.head) / RATE) * 1e9)), uint(0x56bb, 80000000), el(0xe1, float(0xb5, RATE), uint(0x9f, 2))),
    );
  }
  const trackList = el(0x1654ae6b, ...tracks);
  // All blocks in the order of their time; a new cluster at every key picture
  const blocks = video.chunks.map((c) => ({ ...c, track: 1 })).concat(audio ? audio.chunks.map((c) => ({ ...c, track: 2, key: true })) : []);
  blocks.sort((a, b) => a.time - b.time || a.track - b.track);
  const groups = [];
  for (const b of blocks) {
    const g = groups[groups.length - 1];
    if (!g || (b.track === 1 && b.key) || b.time - g.time > 30000) groups.push({ time: b.time, blocks: [b] });
    else g.blocks.push(b);
  }
  const clusters = groups.map((g) =>
    el(0x1f43b675, uint(0xe7, g.time), ...g.blocks.map((b) => {
      const rel = b.time - g.time;
      return el(0xa3, Uint8Array.from([0x80 | b.track, (rel >> 8) & 255, rel & 255, b.key ? 0x80 : 0]), b.data);
    })),
  );
  // The index for searching in the file; fixed number sizes, so its length is known before the places are
  const cues = (places) => el(0x1c53bb6b, ...groups.map((g, i) => el(0xbb, uint(0xb3, g.time, 8), el(0xb7, uint(0xf7, 1), uint(0xf1, places[i], 8)))));
  let at = info.length + trackList.length + cues(groups.map(() => 0)).length;
  const places = clusters.map((c) => {
    const here = at;
    at += c.length;
    return here;
  });
  const segment = el(0x18538067, info, trackList, cues(places), ...clusters);
  return new Blob([...header.parts, ...segment.parts], { type: "video/webm" });
}
