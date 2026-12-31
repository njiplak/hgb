#!/usr/bin/env bun
// Bundles a Motion Canvas project into one self-contained IIFE for QuickJS.
// Usage: bun js/mc/bundle.mjs <project.ts> <out.js>
import { basename, dirname, extname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";

const [entry, out] = process.argv.slice(2);
if (!globalThis.Bun || !entry || !out) {
  console.error("Usage: bun js/mc/bundle.mjs <project.ts> <out.js>");
  process.exit(2);
}

const shims = {
  "@motion-canvas/core": "core.ts",
  "@motion-canvas/2d": "2d.ts",
  "@motion-canvas/2d/jsx-runtime": "jsx-runtime.ts",
  "@motion-canvas/2d/jsx-dev-runtime": "jsx-runtime.ts",
  "@motion-canvas/2d/lib/jsx-runtime": "jsx-runtime.ts",
  "@motion-canvas/2d/lib/jsx-dev-runtime": "jsx-runtime.ts",
};
const shim = (name) => join(import.meta.dir, name);
const project = resolve(entry);
const stem = (path) => basename(path, extname(path));

/** Reads the .meta file next to a scene or project. */
async function readMeta(path) {
  const file = join(dirname(path), `${stem(path)}.meta`);
  return existsSync(file) ? JSON.stringify(await Bun.file(file).json()) : "{}";
}

function resolveModule(path, importer) {
  const base = resolve(dirname(importer), path);
  const found = [base, ...[".tsx", ".ts", ".jsx", ".js"].map((ext) => base + ext)].find((file) => extname(file) && existsSync(file));
  if (!found) throw new Error(`Cannot find "${path}" imported by ${importer}`);
  return found;
}

const result = await Bun.build({
  entrypoints: ["motion-canvas-project"],
  target: "browser",
  format: "iife",
  minify: { syntax: true, whitespace: true, identifiers: false },
  define: { "process.env.NODE_ENV": '"production"' },
  jsx: { runtime: "automatic", importSource: "@motion-canvas/2d/lib", development: false },
  throw: false,
  plugins: [
    {
      name: "hgb-motion-canvas",
      setup(build) {
        build.onResolve({ filter: /^motion-canvas-project$/ }, () => ({ path: `${project}?project`, namespace: "mc-project" }));
        build.onLoad({ filter: /.*/, namespace: "mc-project" }, async () => ({
          loader: "js",
          contents:
            `import { registerProject } from ${JSON.stringify(`mc-file:${shim("host.ts")}`)};\n` +
            `import project from ${JSON.stringify(`mc-file:${project}`)};\n` +
            `registerProject(project, ${JSON.stringify(stem(project))}, ${await readMeta(project)});\n`,
        }));

        build.onResolve({ filter: /\?scene$/ }, ({ path, importer }) => ({
          // Bun tells modules apart by path alone, so the wrapper keeps the suffix.
          path: resolveModule(path.slice(0, -"?scene".length), importer) + "?scene",
          namespace: "mc-scene",
        }));
        build.onLoad({ filter: /.*/, namespace: "mc-scene" }, async ({ path: id }) => {
          const path = id.slice(0, -"?scene".length);
          return {
            loader: "js",
            contents:
              `import { nameScene } from ${JSON.stringify(`mc-file:${shim("host.ts")}`)};\n` +
              `import scene from ${JSON.stringify(`mc-file:${path}`)};\n` +
              `export default nameScene(scene, ${JSON.stringify(stem(path))}, ${await readMeta(path)});\n`,
          };
        });

        // The generated modules import real files through this prefix.
        build.onResolve({ filter: /^mc-file:/ }, ({ path }) => ({ path: path.slice("mc-file:".length), namespace: "file" }));

        // Media and fonts stay on disk: importing one gives its absolute path.
        build.onResolve({ filter: /\.(png|jpe?g|webp|bmp|mp4|mov|m4v|mp3|wav|m4a|aac|ogg|flac|ttf|otf)$/i }, ({ path, importer }) => ({
          path: resolveModule(path, importer),
          namespace: "mc-asset",
        }));
        build.onLoad({ filter: /.*/, namespace: "mc-asset" }, ({ path }) => ({
          loader: "js",
          contents: `export default ${JSON.stringify(path)};\n`,
        }));

        build.onResolve({ filter: /^@motion-canvas\// }, ({ path }) => {
          if (!Object.hasOwn(shims, path)) throw new Error(`"${path}" is not supported by the native renderer`);
          return { path: shim(shims[path]) };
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
  console.error("Only code, scene, image, video, audio and font imports are supported:", result.outputs.map((o) => o.path).join(", "));
  process.exit(1);
}
await mkdir(dirname(resolve(out)), { recursive: true });
await Bun.write(out, scripts[0]);
