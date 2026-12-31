// Fonts registered with loadFont(). Family 0 is the built-in Inter; every other family gets an id
// from 1 up, in the order of registration, so that all handles running one bundle agree on them.

export type FontFace = { familyId: number; family: string; weight: number; italic: boolean; path: string };
type Family = { id: number; name: string; faces: FontFace[] };

const families = new Map<string, Family>();
let nextId = 1;
let rendering = false;

/** Fonts are handed to the renderer before the first frame, so none may turn up later. */
export function setRendering(value: boolean): void {
  rendering = value;
}

// The static Inter files that family 0 consists of.
const BUILT_IN: Record<string, number> = {
  "Inter_400Regular.ttf": 400, "Inter_600SemiBold.ttf": 600, "Inter_800ExtraBold.ttf": 800,
};
const isBuiltIn = (face: FontFace): boolean =>
  !face.italic && BUILT_IN[face.path.slice(face.path.lastIndexOf("/") + 1)] === face.weight;

const unquote = (name: string): string => name.trim().replace(/^(["'])(.*)\1$/, "$2");
const key = (name: string): string => unquote(name).replace(/\s+/g, " ").toLowerCase();

const WEIGHTS: Record<string, number> = { normal: 400, bold: 700 };

// "700", "bold", or the range of a variable font such as "100 900", which gives one face per 100.
function parseWeights(value: unknown): number[] {
  const ends = String(value).trim().split(/\s+/).map((part) => WEIGHTS[part] ?? +part);
  if (ends.length > 2 || ends.some((n) => !(n >= 1 && n <= 1000))) {
    throw new Error(`loadFont(): unsupported weight ${JSON.stringify(value)}`);
  }
  if (ends.length === 1) return [Math.round(ends[0])];
  const weights: number[] = [];
  for (let w = Math.ceil(Math.min(...ends) / 100) * 100; w <= Math.max(...ends); w += 100) weights.push(w);
  return weights.length > 0 ? weights : [Math.round(ends[0])];
}

/** Local path of a media or font source; remote and inline ones cannot be read. */
export function localPath(src: any, what: string): string {
  // require() of an asset gives its module.
  if (typeof src === "object" && src !== null && typeof src.default === "string") src = src.default;
  if (typeof src !== "string" || src === "") throw new Error(`${what} needs a src`);
  if (/^file:\/\//i.test(src)) return decodeURIComponent(src.replace(/^file:\/\/(localhost)?/i, ""));
  if (/^([a-z][a-z0-9+.-]+:|\/\/)/i.test(src)) {
    throw new Error(`${what}: only local files are supported, use staticFile() or an import: ${src.slice(0, 80)}`);
  }
  return src;
}

export type LoadFontOptions = {
  family: string;
  url: string;
  weight?: string | number;
  style?: string;
  format?: string;
  display?: string;
  stretch?: string;
};

export function registerFont({ family, url, weight = "400", style = "normal" }: LoadFontOptions): void {
  if (typeof family !== "string" || key(family) === "") throw new Error("loadFont() needs a family");
  const path = localPath(url, "loadFont()");
  if (!/\.(ttf|otf)$/i.test(path)) throw new Error(`loadFont(): only TTF and OTF files are supported: ${path}`);
  const italic = /^(italic|oblique\b.*)$/.test(style);
  if (!italic && style !== "normal") throw new Error(`loadFont(): unsupported style ${JSON.stringify(style)}`);

  let entry = families.get(key(family));
  for (const value of parseWeights(weight)) {
    const face: FontFace = { familyId: 0, family: unquote(family), weight: value, italic, path };
    const at = entry ? entry.faces.findIndex((f) => f.weight === value && f.italic === italic) : -1;
    if (entry && at >= 0 && entry.faces[at].path === path) continue;
    if (rendering) {
      throw new Error(`loadFont(): "${face.family}" has to be loaded at the top level of a module, not while rendering`);
    }
    if (!entry) families.set(key(family), (entry = { id: 0, name: face.family, faces: [] }));
    if (at >= 0) entry.faces[at] = face;
    else entry.faces.push(face);
    if (entry.id === 0 && !isBuiltIn(face)) {
      if (nextId > 255) throw new Error("loadFont(): more than 255 font families");
      entry.id = nextId++;
    }
  }
}

/** Faces of every family but the built-in one, by family id. */
export function customFaces(): FontFace[] {
  return [...families.values()]
    .filter(({ id }) => id > 0)
    .sort((a, b) => a.id - b.id)
    .flatMap(({ id, name, faces }) => faces.map((face) => ({ ...face, familyId: id, family: name })));
}

/** Id of the first registered family in a CSS `font-family` list, or 0. */
export function familyIdOf(list: string): number {
  if (families.size === 0) return 0;
  for (const name of list.split(",")) {
    const family = families.get(key(name));
    if (family) return family.id;
  }
  return 0;
}
