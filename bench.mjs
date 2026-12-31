// Compares hgb with Remotion on the public examples, in one session and in alternating order.
// Writes every measurement to out/benchmark_comparison.json. From the repository root, with nothing
// heavy open (about ten minutes):
//   (cd examples && npm install && npx remotion browser ensure)
//   blood build hgb.main --release --opt 3 --lto thin -o out/hgb && bun bench.mjs
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const [WIDTH, HEIGHT, FPS] = [1920, 1080, 30];
const SAMPLE_MS = 200;
// Shorter pauses let heat build up, which slows Remotion (busy on the CPU) more than hgb.
const PAUSE_MS = 4000;
const BUNDLE_ROUNDS = 3;
const COLD_ROUNDS = 3;
const ROUNDS = { HelloMotion: 5, SlidesCaptions: 5, HgbLaunch: 3 };
// Remotion's own default, written down so that a run can be repeated.
const CONCURRENCY = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() / 2)));

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("hgb needs macOS on Apple Silicon");
for (const [file, hint] of [[HGB, "build hgb first"], [REMOTION[1], "run npm install in examples/"]]) {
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

/** RSS now, in bytes: summed over `root` and its descendants, and of macOS's video encoder services. */
async function sampleRss(root) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,comm="]);
  const children = new Map();
  const rss = new Map();
  let encoder = 0;
  for (const line of stdout.trim().split("\n")) {
    const [, pid, ppid, kb, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    rss.set(+pid, kb * 1024);
    children.set(+ppid, [...(children.get(+ppid) ?? []), +pid]);
    if (command.endsWith("VTEncoderXPCService")) encoder += kb * 1024;
  }
  let tree = 0;
  for (const queue = [root]; queue.length; ) {
    const pid = queue.pop();
    tree += rss.get(pid) ?? 0;
    queue.push(...(children.get(pid) ?? []));
  }
  return { tree, encoder };
}

/** Runs a command to its end. Both renderers are timed and sampled in exactly this way. */
async function measure(command, cwd = ROOT) {
  await sleep(PAUSE_MS);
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
  const peak = { tree: 0, encoder: 0 };
  let done = false;
  const sampler = (async () => {
    while (!done) {
      const now = await sampleRss(child.pid);
      peak.tree = Math.max(peak.tree, now.tree);
      peak.encoder = Math.max(peak.encoder, now.encoder);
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
    log,
  };
}

const remotionRender = (id, output, { concurrency = CONCURRENCY, flags = [] } = {}) =>
  measure([...REMOTION, "render", REMOTION_BUNDLE, id, output, `--concurrency=${concurrency}`, ...flags], EXAMPLES);
const hgbRender = (id, output, ...flags) => measure([HGB, "render", HGB_BUNDLE, id, "-o", output, ...flags]);

/**
 * Runs every variant once per round, each round in the reverse order of the one before, so that heat
 * and background load reach all of them.
 */
async function interleave(name, rounds, variants) {
  const results = Object.fromEntries(Object.keys(variants).map((v) => [v, []]));
  for (let i = 0; i < rounds; i++) {
    const order = Object.keys(variants);
    if (i % 2) order.reverse();
    for (const variant of order) {
      const { log, ...result } = await variants[variant](variant);
      const stats = log.match(/ (\d+) painted, (\d+) held/);
      if (stats) Object.assign(result, { painted: Number(stats[1]), held: Number(stats[2]) });
      results[variant].push(result);
      console.log(`${name} ${i + 1}/${rounds} ${variant}: ${result.wallMs} ms`);
    }
  }
  return results;
}

const summary = (runs) => ({
  wallMs: spread(runs.map((r) => r.wallMs)),
  largestProcessRssMb: spread(runs.map((r) => r.largestProcessRssMb)),
  treeRssMb: spread(runs.map((r) => r.treeRssMb)),
  encoderServiceRssMb: spread(runs.map((r) => r.encoderServiceRssMb)),
  runs,
});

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

const keyframes = (id) =>
  readdirSync(path.join(FRAMES, id)).filter((f) => f.endsWith(".png")).sort()
    .map((file) => ({ frame: Number(file.match(/\d+/)[0]), file }));

/** Decoded keyframes of a video against Remotion's lossless PNGs. */
async function quality(id, file, isHgb) {
  // Variable frame rates: the picture on screen is the last one that started.
  const times = (await tool("ffprobe", ["-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]))
    .trim().split("\n").map(Number.parseFloat).sort((a, b) => a - b);
  const frames = [];
  for (const { frame, file: png } of keyframes(id)) {
    const shown = times.findLast((t) => t <= frame / FPS + 0.001);
    const seconds = Math.max(0, shown - 0.002);
    const reference = await pixels(path.join(FRAMES, id, png));
    // hgb tags BT.709. Remotion 4 converts with BT.601 by default and leaves the matrix untagged; the
    // other matrix is recorded too, to show that this is the right one.
    const [own, other] = isHgb ? ["bt709", "smpte170m"] : ["smpte170m", "bt709"];
    const decoded = await pixels(file, { seconds, matrix: own });
    const entry = { frame, ...compare(decoded, reference), otherMatrixMae: compare(await pixels(file, { seconds, matrix: other }), reference).mae };
    // Codec loss alone, without the differences between the two painters.
    if (isHgb) entry.againstOwnPainting = compare(decoded, await pixels(path.join(PAINTED, id, png)));
    frames.push(entry);
  }
  const codecLoss = isHgb ? spread(frames.map((f) => f.againstOwnPainting.ssim), 6) : undefined;
  return { ssim: spread(frames.map((f) => f.ssim), 6), mae: spread(frames.map((f) => f.mae), 3), codecOnlySsim: codecLoss, frames };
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
for (const [id, rounds] of Object.entries(ROUNDS)) {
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
    matched = { targetBytes: target, cfr: await matchBitrate(id, target), vfr: await matchBitrate(id, target, "--vfr-holds") };
    variants.matched = (v) => hgbRender(id, mp4(id, v), "--bitrate", String(matched.cfr.bitrate));
    variants["matched-vfr"] = (v) => hgbRender(id, mp4(id, v), "--bitrate", String(matched.vfr.bitrate), "--vfr-holds");
  } else {
    variants.vfr = (v) => hgbRender(id, mp4(id, v), "--vfr-holds");
  }
  if (id === "SlidesCaptions") {
    variants["remotion-hardware"] = (v) => remotionRender(id, mp4(id, v), { flags: ["--hardware-acceleration=required"] });
  }
  const results = await interleave(id, rounds, variants);
  compositions[id] = { frames, seconds: frames / FPS, matchedBitrate: matched, variants: {} };
  for (const [variant, runs] of Object.entries(results)) {
    const s = summary(runs);
    const bytes = statSync(mp4(id, variant)).size;
    compositions[id].variants[variant] = {
      ...s,
      framesPerSecond: round(frames / (s.wallMs.median / 1000), 1),
      mp4Bytes: bytes,
      averageKbps: Math.round((bytes * 8) / (frames / FPS) / 1000),
    };
  }
}

// From the .ts entry point to the MP4 in one command, as a user would type it.
const coldRuns = await interleave("cold HelloMotion", COLD_ROUNDS, {
  remotion: () => measure([...REMOTION, "render", "src/index.ts", "HelloMotion", path.join(OUT, "cold-remotion.mp4"), `--concurrency=${CONCURRENCY}`, "--bundle-cache=false"], EXAMPLES),
  hgb: () => measure([HGB, "render", ENTRY, "HelloMotion", "-o", path.join(OUT, "cold-hgb.mp4")]),
});
for (const name of ["cold-remotion.mp4", "cold-hgb.mp4"]) rmSync(path.join(OUT, name));
const coldHelloMotion = Object.fromEntries(Object.entries(coldRuns).map(([k, v]) => [k, summary(v)]));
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
await Promise.all(Object.entries(compositions).flatMap(([id, c]) => Object.entries(c.variants).map(async ([variant, result]) => {
  result.quality = await quality(id, mp4(id, variant), !variant.startsWith("remotion"));
})));

writeFileSync(path.join(OUT, "benchmark_comparison.json"), `${JSON.stringify({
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
    largestProcessRssMb: "/usr/bin/time -l: the largest single process. For hgb that is hgb itself",
    treeRssMb: `peak RSS summed over the command's process tree, sampled every ~${SAMPLE_MS} ms; shared pages count once per process`,
    encoderServiceRssMb: "peak summed RSS of macOS's VTEncoderXPCService processes, whoever uses them; in no other number",
    quality: "keyframes decoded from the MP4 against Remotion's lossless PNGs, with the SSIM of hgb verify",
  },
  bundle,
  coldHelloMotion,
  compositions,
  verify: { ssim: spread(verify.map((v) => v.ssim), 6), frames: verify },
}, null, 2)}\n`);

const show = ({ median, min, max }) => `${median} (${min}-${max})`;
const table = (rows) => console.table(Object.fromEntries(rows));
table([...Object.entries(bundle).map(([k, v]) => [`bundle ${k}`, v]), ...Object.entries(coldHelloMotion).map(([k, v]) => [`cold HelloMotion ${k}`, v])]
  .map(([k, v]) => [k, { wallMs: show(v.wallMs) }]));
table(Object.entries(compositions).flatMap(([id, c]) => Object.entries(c.variants).map(([variant, r]) => [`${id} ${variant}`, {
  wallMs: show(r.wallMs), mp4Bytes: r.mp4Bytes, ssim: show(r.quality.ssim), largestRss: r.largestProcessRssMb.median, treeRss: r.treeRssMb.median, encoderRss: r.encoderServiceRssMb.median,
}])));
table(verify.map((v) => [`${v.id} ${v.frame}`, { ssim: v.ssim, mae: v.mae.join(" / "), max: v.maxDifference }]));
console.log("load", loadAverageAtStart, "->", loadAverageAtEnd);
