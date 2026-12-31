// Remotion baseline: timed MP4 renders plus reference PNG keyframes.
// Usage: npm run bench            (BENCH_RUNS=n overrides the runs of every composition)
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { openBrowser, renderStill, selectComposition } from "@remotion/renderer";

if (process.platform !== "darwin") {
  throw new Error("bench.mjs parses the macOS output of /usr/bin/time -l");
}

const run = promisify(execFile);
const ROOT = import.meta.dirname;
const OUT = path.join(ROOT, "out");
const BUNDLE = path.join(OUT, "bundle");
const BASELINE = path.join(ROOT, "baseline");
const CLI = path.join(ROOT, "node_modules/@remotion/cli/remotion-cli.js");
const SAMPLE_MS = 200;
// Pinned and recorded so a run can be reproduced (same formula as Remotion's default).
const CONCURRENCY = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() / 2)));
const TARGETS = {
  HelloMotion: { runs: 5, keyframes: [0, 30, 75, 149] },
  SlidesCaptions: { runs: 5, keyframes: [0, 45, 120, 210, 299] },
  HgbLaunch: { runs: 3, keyframes: [0, 150, 450, 750, 1050, 1350, 1600, 1799] },
};

if (process.env.BENCH_RUNS !== undefined) {
  const runs = Number(process.env.BENCH_RUNS);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("BENCH_RUNS must be a positive integer");
  for (const target of Object.values(TARGETS)) target.runs = runs;
}

const round = (n, digits = 2) => Number(n.toFixed(digits));
const toMb = (bytes) => round(bytes / 1024 / 1024, 1);
const rel = (file) => path.relative(ROOT, file);

/** Sum of RSS (bytes) over `rootPid` and all its descendants. */
async function treeRss(rootPid) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="]);
  const children = new Map();
  const rss = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [pid, ppid, kb] = line.trim().split(/\s+/).map(Number);
    rss.set(pid, kb * 1024);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  let sum = 0;
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.pop();
    sum += rss.get(pid) ?? 0;
    queue.push(...(children.get(pid) ?? []));
  }
  return sum;
}

/** Runs the Remotion CLI under /usr/bin/time -l while sampling the process tree. */
async function measure(args) {
  const start = performance.now();
  const child = spawn("/usr/bin/time", ["-l", process.execPath, CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  let wallMs;
  const exit = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", () => (wallMs = performance.now() - start));
    child.on("close", resolve);
  });

  let peakTree = 0;
  let done = false;
  const sampler = (async () => {
    while (!done) {
      peakTree = Math.max(peakTree, await treeRss(child.pid));
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
    }
  })();
  const code = await exit.finally(() => (done = true));
  await sampler;

  const maxRss = log.match(/(\d+)\s+maximum resident set size/);
  if (code !== 0 || !maxRss) throw new Error(`remotion ${args.join(" ")} failed (${code})\n${log}`);
  return {
    wallMs: Math.round(wallMs),
    peakRssMb: toMb(peakTree),
    largestProcessRssMb: toMb(Number(maxRss[1])),
  };
}

await mkdir(OUT, { recursive: true });
console.log("Bundling…");
const bundle = await measure(["bundle", "src/index.ts", "--out-dir", BUNDLE, "--disable-cache"]);

const loadAverageAtStart = os.loadavg().map((n) => round(n));
const compositions = {};
for (const [id, { runs: runCount }] of Object.entries(TARGETS)) {
  const output = path.join(OUT, `${id}.mp4`);
  const { durationInFrames, width, height, fps } = await selectComposition({
    serveUrl: BUNDLE,
    id,
  });
  const runs = [];
  for (let i = 0; i < runCount; i++) {
    await rm(output, { force: true });
    const result = await measure(["render", BUNDLE, id, output, `--concurrency=${CONCURRENCY}`]);
    runs.push({
      ...result,
      effectiveFps: round(durationInFrames / (result.wallMs / 1000)),
      mp4Bytes: (await stat(output)).size,
    });
    console.log(`${id} ${i + 1}/${runCount}`, runs.at(-1));
  }
  // Headline metrics all come from the same run: the one with the median wall time.
  const median = [...runs].sort((a, b) => a.wallMs - b.wallMs)[Math.floor((runCount - 1) / 2)];
  compositions[id] = {
    width,
    height,
    fps,
    durationInFrames,
    ...median,
    fastestWallMs: Math.min(...runs.map((r) => r.wallMs)),
    output: rel(output),
    runs,
  };
}

console.log("Capturing keyframes…");
const browser = await openBrowser("chrome");
try {
  for (const [id, { keyframes }] of Object.entries(TARGETS)) {
    const dir = path.join(BASELINE, "frames", id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const composition = await selectComposition({ serveUrl: BUNDLE, id, puppeteerInstance: browser });
    compositions[id].keyframes = [];
    for (const frame of keyframes) {
      const output = path.join(dir, `frame-${String(frame).padStart(4, "0")}.png`);
      await renderStill({
        serveUrl: BUNDLE,
        composition,
        frame,
        output,
        imageFormat: "png",
        puppeteerInstance: browser,
      });
      compositions[id].keyframes.push({ frame, path: rel(output) });
    }
  }
} finally {
  await browser.close({ silent: true });
}

const { version } = JSON.parse(
  await readFile(path.join(ROOT, "node_modules/remotion/package.json"), "utf8"),
);
const results = {
  generatedAt: new Date().toISOString(),
  machine: {
    platform: os.platform(),
    osVersion: (await run("sw_vers", ["-productVersion"])).stdout.trim(),
    kernel: os.release(),
    arch: os.arch(),
    cpu: os.cpus()[0].model,
    cpuCores: os.cpus().length,
    totalMemoryMb: toMb(os.totalmem()),
    node: process.version,
    remotion: version,
  },
  method: {
    runsPerComposition: Object.fromEntries(Object.entries(TARGETS).map(([id, t]) => [id, t.runs])),
    concurrency: CONCURRENCY,
    loadAverageAtStart,
    headline: "metrics of the run with the median wall time",
    wallMs: "remotion render of a prebuilt bundle: CLI + browser startup, frames, encode",
    peakRssMb: `peak summed RSS of the whole process tree, sampled every ~${SAMPLE_MS} ms; shared pages count once per process`,
    largestProcessRssMb: "maximum resident set size from /usr/bin/time -l: largest single process, not a total",
  },
  bundle,
  compositions,
};
await writeFile(path.join(BASELINE, "results.json"), `${JSON.stringify(results, null, 2)}\n`);

console.table(
  Object.fromEntries(
    Object.entries(compositions).map(([id, c]) => [
      id,
      {
        wallMs: c.wallMs,
        fastestWallMs: c.fastestWallMs,
        effectiveFps: c.effectiveFps,
        peakRssMb: c.peakRssMb,
        largestProcessRssMb: c.largestProcessRssMb,
        mp4Bytes: c.mp4Bytes,
      },
    ]),
  ),
);
