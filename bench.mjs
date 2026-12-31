// Compares hgb with Remotion on the public examples, in one session and in alternating order, and
// times the Motion Canvas trailer with hgb alone. Writes every measurement to
// out/benchmark_comparison.json and a summary to examples/baseline/comparison.json. From the
// repository root, with nothing heavy open:
//   (cd examples && npm install && npx remotion browser ensure)
//   blood build hgb.main --release --opt 3 --lto thin -o out/hgb && bun bench.mjs
// Options:
//   --media  only make the media files of MediaOverlay, in examples/public/generated/
//   --quick  one round of everything, to try this script; writes only out/benchmark_quick.json
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = import.meta.dirname;
const EXAMPLES = path.join(ROOT, "examples");
const OUT = path.join(ROOT, "out");
const HGB = path.join(OUT, "hgb");
const ENTRY = path.join(EXAMPLES, "src/index.ts");
const HGB_BUNDLE = path.join(OUT, "examples.bundle.js");
const REMOTION_BUNDLE = path.join(EXAMPLES, "out/bundle");
const REMOTION = ["node", path.join(EXAMPLES, "node_modules/@remotion/cli/remotion-cli.js")];
const FFMPEG_DIR = path.join(EXAMPLES, "node_modules/@remotion/compositor-darwin-arm64");
const FRAMES = path.join(EXAMPLES, "baseline/frames");
const PAINTED = path.join(OUT, "blood_frames");
// References of MediaOverlay: made here, because its media is made here too, and not for `hgb verify`.
const MEDIA_FRAMES = path.join(OUT, "media_frames");
const MEDIA_KEYFRAMES = [0, 75, 150, 299];
const GENERATED = path.join(EXAMPLES, "public/generated");
const SUMMARY = path.join(EXAMPLES, "baseline/comparison.json");
const TRAILER = {
  entry: path.join(EXAMPLES, "launch/project.ts"),
  bundle: path.join(OUT, "launch.bundle.js"),
  audio: path.join(OUT, "hgb-launch-audio.wav"),
  id: "hgb-launch",
  // One or two of every scene.
  keyframes: [100, 250, 450, 700, 850, 1050, 1200],
};
const QUICK = process.argv.includes("--quick");
const HEVC = ["--codec", "hevc", "--quality", "0.65"];
const [WIDTH, HEIGHT, FPS] = [1920, 1080, 30];
const SAMPLE_MS = 200;
// Shorter pauses let heat build up, which slows Remotion (busy on the CPU) more than hgb.
const PAUSE_MS = 4000;
const rounds = (n) => (QUICK ? 1 : n);
const BUNDLE_ROUNDS = { hgb: rounds(5), "remotion-no-cache": rounds(3), "remotion-cache": rounds(3) };
const COLD_ROUNDS = rounds(3);
const TRAILER_ROUNDS = rounds(3);
const ROUNDS = { HelloMotion: rounds(5), SlidesCaptions: rounds(5), HgbLaunch: rounds(3), MediaOverlay: rounds(3) };
// Remotion's own default, written down so that a run can be repeated.
const CONCURRENCY = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() / 2)));

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("hgb needs macOS on Apple Silicon");
const MEDIA_ONLY = process.argv.includes("--media");
for (const [file, hint] of [[HGB, "build hgb first"], ...(MEDIA_ONLY ? [] : [[REMOTION[1], "run npm install in examples/"]])]) {
  if (!existsSync(file)) throw new Error(`${file} is missing: ${hint}`);
}

const round = (n, digits = 2) => Number(n.toFixed(digits));
const toMb = (bytes) => round(bytes / 1048576, 1);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const load = () => os.loadavg().map((n) => round(n));
const mp4 = (id, variant) => path.join(OUT, `${id}${variant === "hgb" ? "" : `-${variant}`}.mp4`);

function spread(values, digits = 1) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median: round(median, digits), min: round(sorted[0], digits), max: round(sorted.at(-1), digits) };
}

/** RSS now, in bytes: summed over `root` and its descendants, and of macOS's video services. */
async function sampleRss(root) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,comm="]);
  const children = new Map();
  const rss = new Map();
  let encoder = 0;
  let decoder = 0;
  for (const line of stdout.trim().split("\n")) {
    const [, pid, ppid, kb, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    rss.set(+pid, kb * 1024);
    children.set(+ppid, [...(children.get(+ppid) ?? []), +pid]);
    if (command.endsWith("VTEncoderXPCService")) encoder += kb * 1024;
    if (command.endsWith("VTDecoderXPCService")) decoder += kb * 1024;
  }
  let tree = 0;
  for (const queue = [root]; queue.length; ) {
    const pid = queue.pop();
    tree += rss.get(pid) ?? 0;
    queue.push(...(children.get(pid) ?? []));
  }
  return { tree, encoder, decoder };
}

/** Runs a command to its end. Both renderers are timed and sampled in exactly this way. */
async function measure(command, cwd = ROOT) {
  await sleep(PAUSE_MS);
  // Other programs use the services too, and they outlive their work for a while.
  const before = await sampleRss(process.pid);
  const start = performance.now();
  const child = spawn("/usr/bin/time", ["-l", ...command], {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  let wallMs;
  let code;
  const exit = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (c) => { wallMs = performance.now() - start; code = c; });
    child.on("close", resolve);
  });
  const peak = { tree: 0, encoder: 0, decoder: 0 };
  let done = false;
  const sampler = (async () => {
    while (!done) {
      const now = await sampleRss(child.pid);
      peak.tree = Math.max(peak.tree, now.tree);
      peak.encoder = Math.max(peak.encoder, now.encoder);
      peak.decoder = Math.max(peak.decoder, now.decoder);
      await sleep(SAMPLE_MS);
    }
  })();
  await exit.finally(() => (done = true));
  await sampler;
  const largest = log.match(/(\d+)\s+maximum resident set size/);
  if (code !== 0 || !largest) throw new Error(`${command.join(" ")} failed (${code})\n${log}`);
  return {
    wallMs: round(wallMs, 1),
    largestProcessRssMb: toMb(Number(largest[1])),
    treeRssMb: toMb(peak.tree),
    encoderServiceRssMb: toMb(peak.encoder),
    decoderServiceRssMb: toMb(peak.decoder),
    encoderServiceBeforeMb: toMb(before.encoder),
    decoderServiceBeforeMb: toMb(before.decoder),
    log,
  };
}

const remotionRender = (id, output, { concurrency = CONCURRENCY, flags = [] } = {}) =>
  measure([...REMOTION, "render", REMOTION_BUNDLE, id, output, `--concurrency=${concurrency}`, ...flags], EXAMPLES);
const hgbRender = (id, output, ...flags) => measure([HGB, "render", HGB_BUNDLE, id, "-o", output, ...flags]);

/**
 * Runs every variant once per round, each round in the reverse order of the one before, so that heat
 * and background load reach all of them. `rounds` is a number, or one for each variant.
 */
async function interleave(name, rounds, variants) {
  const most = typeof rounds === "number" ? rounds : Math.max(...Object.values(rounds));
  const results = Object.fromEntries(Object.keys(variants).map((v) => [v, []]));
  for (let i = 0; i < most; i++) {
    const order = Object.keys(variants);
    if (i % 2) order.reverse();
    for (const variant of order) {
      if (i >= (rounds[variant] ?? most)) continue;
      const { log, ...result } = await variants[variant](variant);
      const stats = log.match(/ (\d+) painted, (\d+) held/);
      if (stats) Object.assign(result, { painted: Number(stats[1]), held: Number(stats[2]) });
      results[variant].push(result);
      console.log(`${name} ${i + 1}/${rounds[variant] ?? most} ${variant}: ${result.wallMs} ms`);
    }
  }
  return results;
}

const MEASURES = [
  "wallMs", "largestProcessRssMb", "treeRssMb",
  "encoderServiceRssMb", "encoderServiceBeforeMb", "decoderServiceRssMb", "decoderServiceBeforeMb",
];
const summary = (runs) => ({ ...Object.fromEntries(MEASURES.map((m) => [m, spread(runs.map((r) => r[m]))])), runs });

/** `summary` of renders to `file`, with its size. */
function renderSummary(runs, file, frames) {
  const s = summary(runs);
  const bytes = statSync(file).size;
  return {
    ...s,
    framesPerSecond: round(frames / (s.wallMs.median / 1000), 1),
    mp4Bytes: bytes,
    averageKbps: Math.round((bytes * 8) / (frames / FPS) / 1000),
  };
}

async function tool(name, args, options = {}) {
  const env = { ...process.env, DYLD_LIBRARY_PATH: FFMPEG_DIR };
  return (await run(path.join(FFMPEG_DIR, name), ["-v", "error", ...args], { env, maxBuffer: 1 << 26, ...options })).stdout;
}

/** RGBA pixels of a PNG, or of one frame of a video. */
async function pixels(file, { seconds, matrix } = {}) {
  const convert = matrix ? `scale=in_color_matrix=${matrix}:in_range=tv:out_range=pc:flags=bicubic+accurate_rnd+full_chroma_int,` : "";
  const data = await tool("ffmpeg", [
    ...(seconds === undefined ? [] : ["-ss", String(seconds)]), "-i", file, "-frames:v", "1",
    "-vf", `${convert}format=rgba`, "-c:v", "rawvideo", "-f", "image2pipe", "pipe:1",
  ], { encoding: "buffer" });
  if (data.length !== WIDTH * HEIGHT * 4) throw new Error(`${file}: decoded ${data.length} bytes`);
  return data;
}

/** The SSIM of `hgb verify` (pkg/raster/src/ssim.blood): luma, 8x8 windows, 4 pixels apart. */
function compare(a, b) {
  const n = WIDTH * HEIGHT;
  const [la, lb] = [new Float32Array(n), new Float32Array(n)];
  let error = 0;
  for (let i = 0, at = 0; i < n; i++, at += 4) {
    for (let k = 0; k < 3; k++) error += Math.abs(a[at + k] - b[at + k]);
    la[i] = a[at] * 0.299 + a[at + 1] * 0.587 + a[at + 2] * 0.114;
    lb[i] = b[at] * 0.299 + b[at + 1] * 0.587 + b[at + 2] * 0.114;
  }
  let total = 0;
  let windows = 0;
  for (let y = 0; y + 8 <= HEIGHT; y += 4) {
    for (let x = 0; x + 8 <= WIDTH; x += 4) {
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let j = 0; j < 8; j++) {
        for (let i = 0, at = (y + j) * WIDTH + x; i < 8; i++, at++) {
          const p = la[at], q = lb[at];
          sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
        }
      }
      const ma = sa / 64, mb = sb / 64;
      const va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
      total += ((2 * ma * mb + 6.5025) * (2 * cov + 58.5225)) / ((ma * ma + mb * mb + 6.5025) * (va + vb + 58.5225));
      windows++;
    }
  }
  return { ssim: round(total / windows, 6), mae: round(error / n / 3, 3) };
}

const pngName = (frame) => `frame-${String(frame).padStart(4, "0")}.png`;
/** The folder of Remotion's lossless keyframes of a composition. */
const references = (id) => path.join(id === "MediaOverlay" ? MEDIA_FRAMES : FRAMES, id);
const keyframes = (id) =>
  readdirSync(references(id)).filter((f) => f.endsWith(".png")).sort().map((file) => Number(file.match(/\d+/)[0]));

/** Decoded keyframes of a video against lossless PNGs in `wanted`, and for hgb against its own in `painted`. */
async function quality(file, frameNumbers, { wanted, painted }) {
  // Variable frame rates: the picture on screen is the last one that started.
  const times = (await tool("ffprobe", ["-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]))
    .trim().split("\n").map(Number.parseFloat).sort((a, b) => a - b);
  // hgb tags BT.709. Remotion 4 converts with BT.601 by default and leaves the matrix untagged; the
  // other matrix is recorded too, to show that this is the right one.
  const [own, other] = painted ? ["bt709", "smpte170m"] : ["smpte170m", "bt709"];
  const frames = [];
  for (const frame of frameNumbers) {
    const shown = times.findLast((t) => t <= frame / FPS + 0.001);
    const seconds = Math.max(0, shown - 0.002);
    const decoded = await pixels(file, { seconds, matrix: own });
    const entry = { frame };
    if (wanted) {
      const reference = await pixels(path.join(wanted, pngName(frame)));
      Object.assign(entry, compare(decoded, reference));
      entry.otherMatrixMae = compare(await pixels(file, { seconds, matrix: other }), reference).mae;
    }
    // Codec loss alone, without the differences between the two painters.
    if (painted) entry.againstOwnPainting = compare(decoded, await pixels(path.join(painted, pngName(frame))));
    frames.push(entry);
  }
  return {
    ...(wanted && { ssim: spread(frames.map((f) => f.ssim), 6), mae: spread(frames.map((f) => f.mae), 3) }),
    ...(painted && { codecOnlySsim: spread(frames.map((f) => f.againstOwnPainting.ssim), 6) }),
    frames,
  };
}

/** What ffprobe says about the tracks of a file, and how loud the decoded sound is. */
async function inspect(file) {
  const probe = JSON.parse(await tool("ffprobe", ["-count_packets", "-show_streams", "-show_format", "-of", "json", file]));
  const video = probe.streams.find((s) => s.codec_type === "video");
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  const result = {
    seconds: round(Number(probe.format.duration), 3),
    video: {
      codec: video.codec_name, width: video.width, height: video.height, frameRate: video.r_frame_rate,
      packets: Number(video.nb_read_packets), seconds: round(Number(video.duration), 3),
    },
  };
  if (audio) {
    const raw = await tool("ffmpeg", ["-i", file, "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"], { encoding: "buffer" });
    let squares = 0;
    let count = 0;
    for (let at = raw.indexOf("data") + 8; at + 2 <= raw.length; at += 2, count++) squares += (raw.readInt16LE(at) / 32768) ** 2;
    result.audio = {
      codec: audio.codec_name, sampleRate: Number(audio.sample_rate), channels: audio.channels,
      seconds: round(Number(audio.duration), 3), rmsDbfs: round(10 * Math.log10(squares / count)),
    };
  }
  return result;
}

// ---- Media of MediaOverlay ---------------------------------------------------

/** Ten seconds of 16-bit stereo at 48 kHz; `sample` gives a value from -1 to 1 for a time and a side. */
function writeWav(file, sample) {
  const [rate, count] = [48000, 480000];
  const wav = Buffer.alloc(44 + count * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + count * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(count * 4, 40);
  for (let i = 0; i < count; i++) {
    const t = i / rate;
    const fade = Math.min(1, t / 0.05, (10 - t) / 0.05);
    for (const side of [0, 1]) wav.writeInt16LE(Math.round(32767 * fade * sample(t, side)), 44 + 4 * i + 2 * side);
  }
  writeFileSync(file, wav);
}

const sine = (t, hz) => Math.sin(2 * Math.PI * hz * t);
/** Makes the clip, the picture and the sound with hgb and plain JavaScript; none of them is in Git. */
async function makeMedia() {
  mkdirSync(GENERATED, { recursive: true });
  const [clip, badge, bgm, tone] = ["source-10s.mp4", "badge.png", "bgm-10s.wav", "tone-10s.wav"].map((f) => path.join(GENERATED, f));
  // Syllables of a buzzing voice, and slow chords.
  writeWav(tone, (t) => 0.4 * Math.max(0, sine(t, 2.5)) * (sine(t, 160) + 0.5 * sine(t, 320) + 0.25 * sine(t, 480)));
  const chords = [[220, 277.18, 329.63], [174.61, 220, 261.63], [130.81, 164.81, 196], [196, 246.94, 293.66]];
  writeWav(bgm, (t, side) => {
    const bar = t % 2.5;
    return 0.2 * Math.min(1, bar / 0.1, (2.5 - bar) / 0.1) * chords[Math.floor(t / 2.5)].reduce((sum, hz) => sum + sine(t, hz * (side ? 1.002 : 1)), 0);
  });
  await run(HGB, ["render", ENTRY, "SlidesCaptions", "--audio", tone, "-o", clip]);
  await run(HGB, ["still", ENTRY, "HelloMotion", "75", "-o", badge]);
  return Object.fromEntries([clip, badge, bgm, tone].map((file) => {
    const data = readFileSync(file);
    return [path.basename(file), { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }];
  }));
}

/** The --bitrate that makes a file about as large as Remotion's. */
async function matchBitrate(id, targetBytes, ...flags) {
  const file = path.join(OUT, "calibrate.mp4");
  let bitrate = Math.round((targetBytes * 8) / (statSizes[id].frames / FPS));
  const tries = [];
  for (let i = 0; i < 4; i++) {
    await hgbRender(id, file, "--bitrate", String(bitrate), ...flags);
    const bytes = statSync(file).size;
    tries.push({ bitrate, bytes });
    if (Math.abs(bytes / targetBytes - 1) < 0.03) break;
    bitrate = Math.round(bitrate * (targetBytes / bytes));
  }
  rmSync(file);
  return { ...tries.reduce((a, b) => (Math.abs(a.bytes - targetBytes) <= Math.abs(b.bytes - targetBytes) ? a : b)), tries };
}

const media = await makeMedia();
console.log("media", media);
if (MEDIA_ONLY) process.exit();

const version = async (...command) => (await run(command[0], command.slice(1))).stdout.trim();
const powerSource = async () => (await version("pmset", "-g", "batt")).match(/'(.*)'/)?.[1];
const machine = {
  macOS: await version("sw_vers", "-productVersion"),
  cpu: os.cpus()[0].model,
  cpuCores: os.cpus().length,
  memoryMb: toMb(os.totalmem()),
  powerSource: await powerSource(),
  node: await version("node", "--version"),
  bun: await version("bun", "--version"),
  remotion: JSON.parse(readFileSync(path.join(EXAMPLES, "node_modules/remotion/package.json"), "utf8")).version,
  blood: await version("blood", "--version").catch(() => version(path.join(os.homedir(), ".blood/bin/blood"), "--version")),
  hgb: await version(HGB, "--version"),
};
const startedAt = new Date().toISOString();
const loadAverageAtStart = load();
console.log(machine, "load", loadAverageAtStart);

const remotionBundle = (...flags) => measure([...REMOTION, "bundle", "src/index.ts", "--out-dir", REMOTION_BUNDLE, ...flags], EXAMPLES);
await remotionBundle();
const bundleRuns = await interleave("bundle", BUNDLE_ROUNDS, {
  hgb: () => measure(["bun", path.join(ROOT, "js/bundle.mjs"), ENTRY, HGB_BUNDLE]),
  "remotion-no-cache": () => remotionBundle("--bundle-cache=false"),
  // Without --bundle-cache=false, webpack reuses its cache of an earlier run; this fills it again.
  "remotion-cache": async () => { await remotionBundle(); return remotionBundle(); },
});
const bundle = Object.fromEntries(Object.entries(bundleRuns).map(([k, v]) => [k, summary(v)]));

// One untimed render each, so that neither pays for the first start of its programs.
await remotionRender("HelloMotion", mp4("HelloMotion", "remotion"));
await hgbRender("HelloMotion", mp4("HelloMotion", "hgb"));

const statSizes = Object.fromEntries((await version(HGB, "list", HGB_BUNDLE)).split("\n").map((line) => {
  const [id, , , , frames] = line.split(/\s+/);
  return [id, { frames: Number(frames) }];
}));

const compositions = {};
for (const [id, count] of Object.entries(ROUNDS)) {
  const { frames } = statSizes[id];
  const variants = {
    remotion: (v) => remotionRender(id, mp4(id, v)),
    // Not the default, but what somebody in a hurry would try.
    "remotion-all-cores": (v) => remotionRender(id, mp4(id, v), { concurrency: os.cpus().length }),
    hgb: (v) => hgbRender(id, mp4(id, v)),
  };
  let matched;
  if (id === "HgbLaunch") {
    const probe = mp4(id, "remotion");
    await remotionRender(id, probe);
    const target = statSync(probe).size;
    matched = { targetBytes: target, ...(await matchBitrate(id, target)) };
    variants.matched = (v) => hgbRender(id, mp4(id, v), "--bitrate", String(matched.bitrate));
  }
  if (id === "HelloMotion" || id === "SlidesCaptions") variants.vfr = (v) => hgbRender(id, mp4(id, v), "--vfr-holds");
  variants.hevc = (v) => hgbRender(id, mp4(id, v), ...HEVC);
  if (id === "HgbLaunch") variants["hevc-vfr"] = (v) => hgbRender(id, mp4(id, v), ...HEVC, "--vfr-holds");
  if (id === "SlidesCaptions") {
    variants["remotion-hardware"] = (v) => remotionRender(id, mp4(id, v), { flags: ["--hardware-acceleration=required"] });
  }
  const loadBefore = load();
  const results = await interleave(id, count, variants);
  compositions[id] = { frames, seconds: frames / FPS, rounds: count, loadBefore, loadAfter: load(), matchedBitrate: matched, variants: {} };
  for (const [variant, runs] of Object.entries(results)) compositions[id].variants[variant] = renderSummary(runs, mp4(id, variant), frames);
}

// From the .ts entry point to the MP4 in one command, as a user would type it.
const coldRuns = await interleave("cold HelloMotion", COLD_ROUNDS, {
  remotion: () => measure([...REMOTION, "render", "src/index.ts", "HelloMotion", path.join(OUT, "cold-remotion.mp4"), `--concurrency=${CONCURRENCY}`, "--bundle-cache=false"], EXAMPLES),
  hgb: () => measure([HGB, "render", ENTRY, "HelloMotion", "-o", path.join(OUT, "cold-hgb.mp4")]),
});
for (const name of ["cold-remotion.mp4", "cold-hgb.mp4"]) rmSync(path.join(OUT, name));
const coldHelloMotion = Object.fromEntries(Object.entries(coldRuns).map(([k, v]) => [k, summary(v)]));

// The trailer in Motion Canvas: hgb alone, since Motion Canvas renders in an open browser tab.
await run("bun", [path.join(EXAMPLES, "launch/make-audio.mjs"), TRAILER.audio], { cwd: ROOT });
await run("bun", [path.join(ROOT, "js/mc/bundle.mjs"), TRAILER.entry, TRAILER.bundle], { cwd: ROOT });
const trailerFrames = Number((await version(HGB, "list", TRAILER.bundle, "--engine", "motion-canvas")).split("\n")
  .map((line) => line.split(/\s+/)).find(([id]) => id === TRAILER.id)[4]);
const trailerRender = (...flags) => (variant) =>
  measure([HGB, "render", TRAILER.bundle, TRAILER.id, "--engine", "motion-canvas", "--audio", TRAILER.audio, "-o", mp4("trailer", variant), ...flags]);
const trailerLoadBefore = load();
const trailerRuns = await interleave("trailer", TRAILER_ROUNDS, { h264: trailerRender("--bitrate", "6000000"), hevc: trailerRender(...HEVC) });
const trailer = {
  frames: trailerFrames, seconds: round(trailerFrames / FPS, 2), rounds: TRAILER_ROUNDS, loadBefore: trailerLoadBefore, loadAfter: load(),
  variants: Object.fromEntries(Object.entries(trailerRuns).map(([v, runs]) => [v, renderSummary(runs, mp4("trailer", v), trailerFrames)])),
};
const loadAverageAtEnd = load();
const powerSourceAtEnd = await powerSource();

console.log("Timing is done; comparing pictures…");
const verifyLines = (await version(HGB, "verify", ENTRY, "--baseline-dir", FRAMES, "--out-dir", PAINTED)).split("\n");
const verify = verifyLines.slice(1, -1).map((line) => {
  const [id, frame, rest] = line.split("\t");
  const [ssim, r, g, b, max] = rest.match(/[\d.]+/g).map(Number);
  return { id, frame: Number(frame), ssim, mae: [r, g, b], maxDifference: max };
});
for (const v of verify) {
  const png = path.join(v.id, `frame-${String(v.frame).padStart(4, "0")}.png`);
  const mine = compare(await pixels(path.join(PAINTED, png)), await pixels(path.join(FRAMES, png)));
  if (Math.abs(mine.ssim - v.ssim) > 0.00001) throw new Error(`this script's SSIM of ${png} is ${mine.ssim}, hgb verify's is ${v.ssim}`);
}
const mediaOverlay = [];
for (const frame of MEDIA_KEYFRAMES) {
  const [wanted, painted] = [MEDIA_FRAMES, PAINTED].map((dir) => path.join(dir, "MediaOverlay", pngName(frame)));
  mkdirSync(path.dirname(wanted), { recursive: true });
  await run(REMOTION[0], [REMOTION[1], "still", REMOTION_BUNDLE, "MediaOverlay", wanted, `--frame=${frame}`, "--image-format=png"], { cwd: EXAMPLES });
  await run(HGB, ["still", HGB_BUNDLE, "MediaOverlay", String(frame), "-o", painted]);
  mediaOverlay.push({ frame, ...compare(await pixels(painted), await pixels(wanted)) });
}
for (const [id, c] of Object.entries(compositions)) {
  for (const [variant, result] of Object.entries(c.variants)) {
    const file = mp4(id, variant);
    const painted = variant.startsWith("remotion") ? undefined : path.join(PAINTED, id);
    result.quality = await quality(file, keyframes(id), { wanted: references(id), painted });
    result.tracks = await inspect(file);
  }
}
const trailerPainted = path.join(OUT, "trailer_frames");
for (const frame of TRAILER.keyframes) {
  await run(HGB, ["still", TRAILER.bundle, TRAILER.id, String(frame), "--engine", "motion-canvas", "-o", path.join(trailerPainted, pngName(frame))]);
}
for (const [variant, result] of Object.entries(trailer.variants)) {
  result.quality = await quality(mp4("trailer", variant), TRAILER.keyframes, { painted: trailerPainted });
  result.tracks = await inspect(mp4("trailer", variant));
}

const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  machine: { ...machine, powerSourceAtEnd },
  method: {
    order: "one session; every round runs each variant once, in the reverse order of the round before",
    pauseBeforeEachRunMs: PAUSE_MS,
    remotionConcurrency: CONCURRENCY,
    loadAverageAtStart,
    loadAverageAtEnd,
    render: "wall time of the whole command on a prebuilt bundle, after one untimed render each",
    variants: {
      remotion: "Remotion's defaults: x264 at CRF 18, constant 30 fps",
      "remotion-all-cores": `the same with --concurrency=${os.cpus().length}`,
      "remotion-hardware": "the same as remotion with --hardware-acceleration=required",
      hgb: "H.264 at the default bitrate of 8 Mbps, constant 30 fps",
      matched: "H.264 at the bitrate that gives a file about as large as Remotion's, constant 30 fps",
      vfr: "hgb with --vfr-holds: variable frame rate",
      hevc: `${HEVC.join(" ")}, constant 30 fps`,
      "hevc-vfr": `${HEVC.join(" ")} --vfr-holds: variable frame rate`,
    },
    largestProcessRssMb: "/usr/bin/time -l: the largest single process. For hgb that is hgb itself",
    treeRssMb: `peak RSS summed over the command's process tree, sampled every ~${SAMPLE_MS} ms; shared pages count once per process`,
    serviceRssMb: "peak summed RSS of macOS's VTEncoderXPCService and VTDecoderXPCService processes, whoever uses them, and what they held just before the run; in no other number",
    quality: "keyframes decoded from the MP4 against Remotion's lossless PNGs, with the SSIM of hgb verify; codecOnlySsim is against hgb's own lossless frames",
    mediaOverlay: "MediaOverlay before any video encoding of the output: PNGs of hgb still against PNGs of remotion still",
  },
  media,
  bundle,
  coldHelloMotion,
  compositions,
  mediaOverlay: { ssim: spread(mediaOverlay.map((v) => v.ssim), 6), frames: mediaOverlay },
  trailer,
  verify: { ssim: spread(verify.map((v) => v.ssim), 6), frames: verify },
};
writeFileSync(path.join(OUT, QUICK ? "benchmark_quick.json" : "benchmark_comparison.json"), `${JSON.stringify(report, null, 2)}\n`);
if (!QUICK) {
  // The summary keeps the wall time of every run, and drops the memory of single runs.
  const compact = (key, value) => (key === "runs" ? value.map((r) => r.wallMs) : value);
  const text = JSON.stringify(report, compact, 2)
    // Short lists and spreads on one line.
    .replace(/([[{])\n\s+([^[\]{}]{1,150}?)\n\s+([\]}])/g, (_, open, body, close) => `${open} ${body.replace(/\n\s+/g, " ")} ${close}`);
  if (text.includes(os.homedir())) throw new Error("the summary has a path of this machine in it");
  JSON.parse(text);
  writeFileSync(SUMMARY, `${text}\n`);
}

const show = ({ median, min, max }) => `${median} (${min}-${max})`;
const table = (rows) => console.table(Object.fromEntries(rows));
table([...Object.entries(bundle).map(([k, v]) => [`bundle ${k}`, v]), ...Object.entries(coldHelloMotion).map(([k, v]) => [`cold HelloMotion ${k}`, v])]
  .map(([k, v]) => [k, { wallMs: show(v.wallMs) }]));
table(Object.entries(compositions).flatMap(([id, c]) => Object.entries(c.variants).map(([variant, r]) => [`${id} ${variant}`, {
  wallMs: show(r.wallMs), mp4Bytes: r.mp4Bytes, ssim: show(r.quality.ssim), largestRss: r.largestProcessRssMb.median, treeRss: r.treeRssMb.median, encoderRss: r.encoderServiceRssMb.median, decoderRss: r.decoderServiceRssMb.median,
}])));
table(Object.entries(trailer.variants).map(([variant, r]) => [`trailer ${variant}`, {
  wallMs: show(r.wallMs), fps: r.framesPerSecond, mp4Bytes: r.mp4Bytes, codecOnlySsim: show(r.quality.codecOnlySsim), rss: show(r.largestProcessRssMb),
}]));
table(mediaOverlay.map((v) => [`MediaOverlay PNG ${v.frame}`, { ssim: v.ssim, mae: v.mae }]));
table(verify.map((v) => [`${v.id} ${v.frame}`, { ssim: v.ssim, mae: v.mae.join(" / "), max: v.maxDifference }]));
console.log("load", loadAverageAtStart, "->", loadAverageAtEnd);
