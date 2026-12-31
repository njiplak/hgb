#!/usr/bin/env bun
// Bundles a Remotion entry point into one self-contained IIFE for QuickJS.
// Usage: bun js/bundle.mjs <entry.ts> <out.js>
import { dirname, join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";

const [entry, out] = process.argv.slice(2);
if (!globalThis.Bun || !entry || !out) {
  console.error("Usage: bun js/bundle.mjs <entry.ts> <out.js>");
  process.exit(2);
}

const shims = {
  remotion: "remotion-shim.ts",
  "@remotion/fonts": "fonts-shim.ts",
  react: "react-shim.ts",
  "react/jsx-runtime": "jsx-runtime.ts",
  "react/jsx-dev-runtime": "jsx-runtime.ts",
};

const result = await Bun.build({
  entrypoints: [resolve(entry)],
  target: "browser",
  format: "iife",
  minify: { syntax: true, whitespace: true, identifiers: false },
  define: { "process.env.NODE_ENV": '"production"' },
  throw: false,
  plugins: [
    {
      name: "hgb-shims",
      setup(build) {
        build.onResolve({ filter: /^(@?remotion|react|react-dom)(\/|$)/ }, ({ path }) => {
          if (!Object.hasOwn(shims, path)) throw new Error(`"${path}" is not supported by the native renderer`);
          return { path: join(import.meta.dir, shims[path]) };
        });
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
const scripts = result.outputs.filter((output) => output.kind === "entry-point");
if (result.outputs.length !== 1 || scripts.length !== 1) {
  console.error("Asset and CSS imports are not supported:", result.outputs.map((o) => o.path).join(", "));
  process.exit(1);
}
await mkdir(dirname(resolve(out)), { recursive: true });
await Bun.write(out, scripts[0]);
