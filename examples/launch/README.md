# hgb launch trailer

42 seconds of 1080p30 in Motion Canvas, rendered by `hgb`. The 3D is plain TypeScript
([lib/mesh3d.ts](lib/mesh3d.ts)): it projects, lights and sorts polygons, and draws them as `Line` and `Circle` nodes.

From the repository root:

```sh
bun examples/launch/make-audio.mjs out/hgb-launch-audio.wav
./out/hgb render examples/launch/project.ts hgb-launch --audio out/hgb-launch-audio.wav --bitrate 6000000 -o out/hgb-launch-trailer.mp4
```

Leave out `--audio` for a silent video. [timeline.ts](timeline.ts) holds every cue; the scenes and the soundtrack both
read it, so run both commands after changing it.

Speed and memory numbers are medians from [comparison.json](../baseline/comparison.json). Two sizes are not benchmark
results: 3.0 MB is the binary, and 250+ MB is a lower bound for Chromium, Node and FFmpeg on disk. Bun, which `hgb` needs
to bundle TypeScript, is not in either.
