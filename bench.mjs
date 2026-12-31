// Compares the release binary with the Remotion baseline and writes out/benchmark_comparison.json.
// Run from the repository root, with nothing heavy open:
//   blood build hgb.main --release --opt 3 --lto thin -o out/hgb && bun bench.mjs
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";

const RUNS = 5;
const REMOTION_RUNS = 3;
const BUNDLE = "out/examples.bundle.js";
const PROBE_DIR = "examples/node_modules/@remotion/compositor-darwin-arm64";

const round = (n, digits = 2) => Number(n.toFixed(digits));
const median = (runs) => [...runs].sort((a, b) => a.wallMs - b.wallMs)[Math.floor((runs.length - 1) / 2)];

function timed(args, cwd = ".") {
  const start = performance.now();
  const r = spawnSync("/usr/bin/time", ["-l", ...args], { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const wallMs = round(performance.now() - start, 1);
  if (r.status !== 0) throw new Error(`${args.join(" ")} failed\n${r.stdout}${r.stderr}`);
  return { wallMs, stdout: r.stdout, maxRssMb: round(Number(r.stderr.match(/(\d+)\s+maximum resident/)[1]) / 1048576, 1) };
}

function probe(file) {
  const args = ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries",
    "stream=codec_name,width,height,r_frame_rate,nb_frames,nb_read_packets,duration", "-of", "json", file];
  const r = spawnSync(`${PROBE_DIR}/ffprobe`, args, { encoding: "utf8", env: { ...process.env, DYLD_LIBRARY_PATH: PROBE_DIR } });
  if (r.status !== 0 || r.stderr) throw new Error(`ffprobe ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout).streams[0];
}

function blood(id, runCount) {
  const file = `out/${id}.mp4`;
  const runs = [];
  for (let i = 0; i < runCount; i++) {
    rmSync(file, { force: true });
    const { wallMs, stdout, maxRssMb } = timed(["out/hgb", "render", BUNDLE, id, "-o", file]);
    const [, frames, painted, held] = stdout.match(/: (\d+) frames .* (\d+) painted, (\d+) held/).map(Number);
    runs.push({ wallMs, effectiveFps: round((frames / wallMs) * 1000, 1), peakRssMb: maxRssMb, mp4Bytes: statSync(file).size, frames, painted, held });
  }
  return { ...median(runs), ffprobe: probe(file), runs };
}

const baseline = JSON.parse(readFileSync("examples/baseline/results.json", "utf8"));
const loadAverageAtStart = os.loadavg().map((n) => round(n));
const bundle = median([1, 2, 3, 4, 5].map(() => timed(["bun", "js/bundle.mjs", "examples/src/index.ts", BUNDLE])));

const compositions = {};
for (const id of ["HelloMotion", "SlidesCaptions"]) {
  const mine = blood(id, RUNS);
  // Remotion again, right after, so both saw the same machine.
  const again = [];
  for (let i = 0; i < REMOTION_RUNS; i++) {
    const out = `${process.cwd()}/out/remotion-check.mp4`;
    const cli = "node_modules/@remotion/cli/remotion-cli.js";
    again.push(timed(["node", cli, "render", "out/bundle", id, out, "--concurrency=5"], "examples").wallMs);
    rmSync(out);
  }
  const rerunMs = median(again.map((wallMs) => ({ wallMs }))).wallMs;
  const { wallMs, effectiveFps, peakRssMb, largestProcessRssMb, mp4Bytes } = baseline.compositions[id];
  compositions[id] = {
    blood: mine,
    remotion: { wallMs, effectiveFps, peakRssMb, largestProcessRssMb, mp4Bytes, rerunMedianWallMs: rerunMs, rerunWallMs: again },
    speedup: { vsBaseline: round(wallMs / mine.wallMs), vsRerun: round(rerunMs / mine.wallMs) },
    rssRatio: round(peakRssMb / mine.peakRssMb, 1),
    mp4SizeRatio: round(mine.mp4Bytes / mp4Bytes),
  };
  console.log(id, { ...compositions[id], blood: { ...mine, runs: mine.runs.map((r) => r.wallMs) } });
}
compositions.SlidesCaptionsLong = { blood: blood("SlidesCaptionsLong", 1), remotion: null };
console.log("SlidesCaptionsLong", compositions.SlidesCaptionsLong.blood);

writeFileSync("out/benchmark_comparison.json", JSON.stringify({
  generatedAt: new Date().toISOString(),
  machine: baseline.machine,
  method: {
    headline: "metrics of the run with the median wall time; both sides render a prebuilt bundle",
    loadAverageAtStart,
    bloodPeakRssMb: "/usr/bin/time -l of the one renderer process; macOS encodes in a system service that isn't counted",
    remotionPeakRssMb: "summed over the Node, Chrome and FFmpeg process tree; shared pages count once per process",
  },
  bundle: { blood: { wallMs: bundle.wallMs, peakRssMb: bundle.maxRssMb }, remotion: baseline.bundle },
  compositions,
}, null, 2) + "\n");
console.log("bundle", bundle.wallMs, "ms");
