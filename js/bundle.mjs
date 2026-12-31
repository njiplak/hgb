#!/usr/bin/env bun
// Bundles a Remotion entry point into one self-contained IIFE for QuickJS.
// Usage: bun js/bundle.mjs <entry.ts> <out.js>
import { existsSync, readdirSync, statSync } from "node:fs";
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

/**
 * The public/ folder for staticFile(): in the folder of the entry point or the nearest one above it,
 * but not outside the project. "" when there is none.
 */
function findPublicDir(from) {
  for (let dir = from; ; dir = dirname(dir)) {
    // Compared by name: on a case-insensitive disk ~/Public would count as well.
    const names = existsSync(dir) ? readdirSync(dir) : [];
    if (names.includes("public") && statSync(join(dir, "public")).isDirectory()) return join(dir, "public");
    if (names.includes("package.json") || names.includes(".git") || dir === dirname(dir)) return "";
  }
}

function resolveAsset(path, importer) {
  const file = path.startsWith(".") || path.startsWith("/") ? resolve(dirname(importer), path) : Bun.resolveSync(path, dirname(importer));
  if (!existsSync(file)) throw new Error(`Cannot find "${path}" imported by ${importer}`);
  return file;
}

const result = await Bun.build({
  entrypoints: [resolve(entry)],
  target: "browser",
  format: "iife",
  minify: { syntax: true, whitespace: true, identifiers: false },
  define: {
    "process.env.NODE_ENV": '"production"',
    __HGB_PUBLIC_DIR__: JSON.stringify(findPublicDir(dirname(resolve(entry)))),
  },
  throw: false,
  plugins: [
    {
      name: "hgb-shims",
      setup(build) {
        build.onResolve({ filter: /^(@?remotion|react|react-dom)(\/|$)/ }, ({ path }) => {
          if (!Object.hasOwn(shims, path)) throw new Error(`"${path}" is not supported by the native renderer`);
          return { path: join(import.meta.dir, shims[path]) };
        });

        // Media and fonts stay on disk: importing one gives its absolute path.
        build.onResolve({ filter: /\.(png|jpe?g|webp|bmp|mp4|mov|m4v|wav|mp3|m4a|ttf|otf)$/i }, ({ path, importer }) => ({
          path: resolveAsset(path, importer),
          namespace: "hgb-asset",
        }));
        build.onLoad({ filter: /.*/, namespace: "hgb-asset" }, ({ path }) => ({
          loader: "js",
          contents: `export default ${JSON.stringify(path)};\n`,
        }));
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
  console.error("Only code, image, video, audio and font imports are supported:", result.outputs.map((o) => o.path).join(", "));
  process.exit(1);
}
await mkdir(dirname(resolve(out)), { recursive: true });
await Bun.write(out, scripts[0]);
