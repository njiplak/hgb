// A small software 3D pipeline: rotate, project, cull, light, sort by depth,
// and hand the result to Motion Canvas as plain 2D polygons, lines and circles.
//
// Space: x right, y down, z away from the viewer. The camera sits at z = -zOffset.
import {Circle, Line} from '@motion-canvas/2d';

export type Vec3 = [number, number, number];
/** Row-major 3x3 matrix. */
export type Mat3 = [number, number, number, number, number, number, number, number, number];

// ---- Math ------------------------------------------------------------------

export const rotX = (a: number): Mat3 => [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
export const rotY = (a: number): Mat3 => [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)];
export const rotZ = (a: number): Mat3 => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];

export function mul(...matrices: Mat3[]): Mat3 {
  return matrices.reduce((m, n) => {
    const out = [] as unknown as Mat3;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) out[3 * r + c] = m[3 * r] * n[c] + m[3 * r + 1] * n[3 + c] + m[3 * r + 2] * n[6 + c];
    }
    return out;
  });
}
export const apply = (m: Mat3, [x, y, z]: Vec3): Vec3 => [
  m[0] * x + m[1] * y + m[2] * z,
  m[3] * x + m[4] * y + m[5] * z,
  m[6] * x + m[7] * y + m[8] * z,
];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const normalize = (a: Vec3): Vec3 => scale(a, 1 / (Math.hypot(...a) || 1));

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const IDENTITY: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

// ---- Color -----------------------------------------------------------------

type Rgb = [number, number, number];

/** Blood from shadow to highlight. Values above 1 are specular. */
const RAMP: [number, Rgb][] = [
  [0, [0x2a, 0x04, 0x09]],
  [0.35, [0x74, 0x0c, 0x1e]],
  [0.7, [0xd9, 0x1e, 0x36]],
  [1, [0xff, 0x3b, 0x4e]],
  [1.5, [0xff, 0xb4, 0xa8]],
];
const FOG: Rgb = [0x12, 0x02, 0x06];

function shade(intensity: number, fog: number): string {
  let i = 1;
  while (i < RAMP.length - 1 && intensity > RAMP[i][0]) i++;
  const [from, a] = RAMP[i - 1];
  const [to, b] = RAMP[i];
  const k = clamp01((intensity - from) / (to - from));
  const mix = a.map((v, c) => Math.round((v + (b[c] - v) * k) * (1 - fog) + FOG[c] * fog));
  return `rgb(${mix.join(',')})`;
}
export const glow = (alpha: number, rgb: Rgb = [255, 59, 78]) => `rgba(${rgb.join(',')},${clamp01(alpha).toFixed(3)})`;
export const HOT: Rgb = [255, 176, 164];

// ---- Meshes ----------------------------------------------------------------

export interface Mesh {
  vertices: Vec3[];
  /** Vertex indices, in either winding: all meshes here are convex enough to orient from the center. */
  faces: number[][];
}

export function icosahedron(): Mesh {
  const p = (1 + Math.sqrt(5)) / 2;
  const vertices = (
    [[-1, p, 0], [1, p, 0], [-1, -p, 0], [1, -p, 0], [0, -1, p], [0, 1, p], [0, -1, -p], [0, 1, -p], [p, 0, -1], [p, 0, 1], [-p, 0, -1], [-p, 0, 1]] as Vec3[]
  ).map(normalize);
  const faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  return {vertices, faces};
}

/** Splits every triangle in four and pushes the new corners out to the unit sphere. */
export function subdivide({vertices, faces}: Mesh): Mesh {
  const out = vertices.slice();
  const middles = new Map<string, number>();
  const middle = (a: number, b: number) => {
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    let index = middles.get(key);
    if (index === undefined) {
      index = out.push(normalize(add(vertices[a], vertices[b]))) - 1;
      middles.set(key, index);
    }
    return index;
  };
  return {
    vertices: out,
    faces: faces.flatMap(([a, b, c]) => {
      const [ab, bc, ca] = [middle(a, b), middle(b, c), middle(c, a)];
      return [[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]];
    }),
  };
}

/** Gives a sphere the uneven surface of a folded protein. */
function lumpy({vertices, faces}: Mesh, seed: number, amount: number): Mesh {
  const bump = ([x, y, z]: Vec3) => Math.sin(3.1 * x + seed) * Math.sin(2.7 * y + 2 * seed) + Math.sin(3.7 * z + 3 * seed) * 0.7;
  return {faces, vertices: vertices.map(v => scale(v, 1 + amount * bump(v)))};
}

// ---- Camera and display list -----------------------------------------------

export interface Camera {
  /** Vertical field of view in degrees. */
  fov: number;
  zOffset: number;
  /** Where the origin lands on screen. */
  x?: number;
  y?: number;
  height?: number;
}
export interface Projected {
  x: number;
  y: number;
  /** Pixels per unit at this depth. */
  scale: number;
  depth: number;
}

const KEY_LIGHT = normalize([-0.55, -0.75, -0.6]);
const RIM_LIGHT = normalize([0.8, 0.25, 0.55]);
const NEAR = 0.05;

/** Collects primitives in 3D and returns them as nodes, farthest first. */
export class Scene3D {
  private items: {depth: number; nodes: any[]}[] = [];
  private focal: number;
  /** Polygons that survived culling. */
  polygons = 0;

  constructor(
    readonly camera: Camera,
    /** Depth range over which things sink into the dark. */
    readonly fog: [number, number] = [Infinity, Infinity],
  ) {
    this.focal = (camera.height ?? 1080) / 2 / Math.tan((camera.fov * Math.PI) / 360);
  }
  project([x, y, z]: Vec3): Projected {
    const depth = z + this.camera.zOffset;
    const s = this.focal / Math.max(depth, NEAR);
    return {x: (this.camera.x ?? 0) + x * s, y: (this.camera.y ?? 0) + y * s, scale: s, depth};
  }
  private fogAt(depth: number): number {
    const [near, far] = this.fog;
    return near === Infinity ? 0 : clamp01((depth - near) / (far - near));
  }

  /** Flat shaded: ambient, wrapped Lambert key light, back rim light and a tight highlight. */
  mesh(mesh: Mesh, {matrix = IDENTITY, position = [0, 0, 0] as Vec3, size = 1, light = 1, edge = 0.22} = {}): void {
    const world = mesh.vertices.map(v => add(scale(apply(matrix, v), size), position));
    const eye: Vec3 = [0, 0, -this.camera.zOffset];
    for (const face of mesh.faces) {
      const points = face.map(i => world[i]);
      const center = scale(points.reduce(add), 1 / points.length);
      let normal = normalize(cross(sub(points[1], points[0]), sub(points[2], points[0])));
      if (dot(normal, sub(center, position)) < 0) normal = scale(normal, -1);
      const view = normalize(sub(eye, center));
      const facing = dot(normal, view);
      if (facing <= 0) continue;
      const lambert = Math.max(0, dot(normal, KEY_LIGHT));
      const rim = Math.pow(1 - facing, 2.2) * Math.max(0, dot(normal, RIM_LIGHT) + 0.25);
      const highlight = Math.pow(Math.max(0, dot(normal, normalize(add(KEY_LIGHT, view)))), 26);
      const intensity = light * (0.05 + 0.9 * lambert + 0.95 * rim + 0.42 * highlight);
      const flat = points.map(p => this.project(p));
      const depth = center[2] + this.camera.zOffset;
      const fog = this.fogAt(depth);
      this.polygons++;
      this.items.push({
        depth,
        nodes: [
          new Line({
            points: flat.map(({x, y}) => [x, y]),
            closed: true,
            lineJoin: 'round',
            fill: shade(intensity, fog),
            stroke: shade(intensity + edge, fog),
            lineWidth: 1.4,
          }),
        ],
      });
    }
  }

  /** A glowing stroke through 3D points: a wide faint line under a thin bright one. */
  stroke(points: Vec3[], alpha: number, width = 2, {halo = 5, rgb = undefined as Rgb | undefined} = {}): void {
    if (alpha < 0.01 || points.some(p => p[2] + this.camera.zOffset < NEAR)) return;
    const flat = points.map(p => this.project(p));
    const line = flat.map(({x, y}) => [x, y]);
    const depth = flat.reduce((sum, p) => sum + p.depth, 0) / flat.length;
    const nodes = [new Line({points: line, stroke: glow(alpha, rgb), lineWidth: width, lineJoin: 'round'})];
    if (halo > 0) nodes.unshift(new Line({points: line, stroke: glow(alpha * 0.16), lineWidth: width * halo, lineJoin: 'round'}));
    this.items.push({depth, nodes});
  }

  /** A glowing particle. `size` is its radius in world units. */
  particle(position: Vec3, size: number, alpha: number, halo = 3.4): void {
    const {x, y, scale: s, depth} = this.project(position);
    if (alpha < 0.01 || depth < NEAR) return;
    const d = 2 * size * s;
    this.items.push({
      depth,
      nodes: [
        new Circle({x, y, size: d * halo, fill: glow(alpha * 0.12)}),
        new Circle({x, y, size: d * halo * 0.55, fill: glow(alpha * 0.25)}),
        new Circle({x, y, size: d, fill: glow(alpha, HOT)}),
      ],
    });
  }

  nodes(): any[] {
    return this.items.sort((a, b) => b.depth - a.depth).flatMap(item => item.nodes);
  }
}

/** Points of a circle around `center`, in the plane that `matrix` turns the xy plane into. */
function ringPoints(center: Vec3, radius: number, matrix: Mat3, count: number): Vec3[] {
  return Array.from({length: count + 1}, (_, i) => {
    const a = (i / count) * 2 * Math.PI;
    return add(center, apply(matrix, [radius * Math.cos(a), radius * Math.sin(a), 0]));
  });
}

/** A ring cut into short pieces, so that things can pass in front of one half and behind the other. */
export function ring(scene: Scene3D, center: Vec3, radius: number, matrix: Mat3, alpha: number, width: number, pieces = 24, rgb?: Rgb): void {
  const points = ringPoints(center, radius, matrix, pieces * 2);
  const depth = center[2] + scene.camera.zOffset;
  for (let i = 0; i < pieces; i++) {
    const part = points.slice(2 * i, 2 * i + 3);
    const near = clamp01(0.5 - (part[1][2] + scene.camera.zOffset - depth) / (2 * radius));
    scene.stroke(part, alpha * (0.3 + 0.7 * near), width * (0.6 + 0.6 * near), {rgb});
  }
}

// ---- 1. Hemoglobin ---------------------------------------------------------

const BALL = subdivide(icosahedron());
const SUBUNITS = [0.4, 1.9, 3.3, 5.2].map(seed => lumpy(BALL, seed, 0.075));
const CORNERS = ([[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]] as Vec3[]).map(normalize);
const IRON = icosahedron();

/** A six-sided rod from a to b, as a mesh in world space. */
function rod(a: Vec3, b: Vec3, radius: number): Mesh {
  const axis = normalize(sub(b, a));
  const u = normalize(cross(axis, Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
  const v = cross(axis, u);
  const vertices: Vec3[] = [];
  for (const end of [a, b]) {
    for (let i = 0; i < 6; i++) {
      const t = (i / 6) * 2 * Math.PI;
      vertices.push(add(end, add(scale(u, radius * Math.cos(t)), scale(v, radius * Math.sin(t)))));
    }
  }
  return {vertices, faces: Array.from({length: 6}, (_, i) => [i, (i + 1) % 6, 6 + ((i + 1) % 6), 6 + i])};
}

/**
 * Four subunits around a glowing core, each carrying a heme: a ring with an
 * iron atom in its middle. `spread` is the distance of the subunits from the center.
 */
export function hemoglobin(scene: Scene3D, time: number, matrix: Mat3, {spread = 1.36, size = 0.93, orbits = 1} = {}): void {
  const centers = CORNERS.map(corner => apply(matrix, scale(corner, spread)));
  centers.forEach((center, i) => {
    scene.mesh(SUBUNITS[i], {matrix: mul(matrix, rotY(time * 0.5 + i), rotX(i * 1.3)), position: center, size});
    // The heme floats just above the outer side of its subunit.
    const out = normalize(center);
    const side = normalize(cross(out, [0.2, 1, 0.1]));
    const up = cross(out, side);
    const plane: Mat3 = [side[0], up[0], out[0], side[1], up[1], out[1], side[2], up[2], out[2]];
    const heme = scale(out, spread + size * 1.2);
    ring(scene, heme, 0.42, plane, 0.95, 3.4, 16, HOT);
    ring(scene, heme, 0.27, plane, 0.6, 1.8, 12);
    scene.mesh(IRON, {matrix: rotY(time * 2 + i), position: heme, size: 0.13, light: 1.7});
  });
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const [a, b] = [centers[i], centers[j]];
      const middle = scale(add(a, b), 0.5);
      const bond = rod(sub(a, middle), sub(b, middle), 0.1);
      scene.mesh(bond, {position: middle, light: 1.25});
    }
  }
  scene.particle([0, 0, 0], 0.16 + 0.03 * Math.sin(time * 9), 1, 5);
  if (orbits > 0) {
    ring(scene, [0, 0, 0], 3.05, mul(rotX(1.25 + 0.15 * Math.sin(time)), rotY(0.35)), 0.6 * orbits, 2.4, 48);
    ring(scene, [0, 0, 0], 3.4, mul(rotX(1.75), rotY(-0.5 + 0.1 * time)), 0.35 * orbits, 1.8, 48);
    for (let i = 0; i < 10; i++) {
      const a = time * 1.4 + (i / 10) * 2 * Math.PI;
      const tilt = i % 2 ? mul(rotX(1.75), rotY(-0.5 + 0.1 * time)) : mul(rotX(1.25 + 0.15 * Math.sin(time)), rotY(0.35));
      const r = i % 2 ? 3.4 : 3.05;
      scene.particle(apply(tilt, [r * Math.cos(a), r * Math.sin(a), 0]), 0.035, 0.9 * orbits);
    }
  }
}

// ---- 2. Globe --------------------------------------------------------------

/** Evenly spread points on the unit sphere. */
const NODES: Vec3[] = Array.from({length: 120}, (_, i) => {
  const y = 1 - (2 * i + 1) / 120;
  const r = Math.sqrt(1 - y * y);
  const a = i * Math.PI * (3 - Math.sqrt(5));
  return [r * Math.cos(a), y, r * Math.sin(a)];
});
/** Pairs that are roughly 60 degrees apart. */
const LINKS = Array.from({length: 12}, (_, i) => {
  const from = (i * 29 + 7) % 120;
  const to = NODES.findIndex((node, j) => j > (i * 17) % 60 && Math.abs(dot(node, NODES[from]) - 0.5) < 0.12);
  return [from, to];
}).filter(([, to]) => to >= 0);

const onSphere = (latitude: number, longitude: number): Vec3 => [
  Math.cos(latitude) * Math.cos(longitude),
  Math.sin(latitude),
  Math.cos(latitude) * Math.sin(longitude),
];

/** Latitude and longitude wires, surface nodes, and arcs with pulses running along them. */
export function globe(scene: Scene3D, time: number, matrix: Mat3, {radius = 1, alpha = 1, arcs = 1} = {}): void {
  const eye: Vec3 = [0, 0, -scene.camera.zOffset];
  /** 0 on the far side to 1 facing the viewer. */
  const front = (p: Vec3) => clamp01(0.5 + 0.62 * dot(normalize(p), normalize(sub(eye, p))));
  const wire = (at: (k: number) => Vec3, pieces: number, width: number) => {
    for (let i = 0; i < pieces; i++) {
      const part = [0, 0.5, 1].map(k => scale(apply(matrix, at((i + k) / pieces)), radius));
      const f = front(part[1]);
      scene.stroke(part, alpha * (0.07 + 0.55 * f * f), width * (0.7 + 0.6 * f), {halo: f > 0.55 ? 4 : 0});
    }
  };
  for (let i = 1; i < 10; i++) wire(k => onSphere((i / 10 - 0.5) * Math.PI, k * 2 * Math.PI), 32, 1.5);
  for (let i = 0; i < 14; i++) wire(k => onSphere((k - 0.5) * Math.PI, (i / 14) * 2 * Math.PI), 16, 1.5);
  NODES.forEach((node, i) => {
    const p = scale(apply(matrix, node), radius);
    const f = front(p);
    const twinkle = 0.75 + 0.25 * Math.sin(time * 5 + i * 1.7);
    scene.particle(p, radius * (0.007 + 0.009 * f), alpha * twinkle * (0.1 + 0.9 * f * f), 3.6);
  });
  if (arcs <= 0) return;
  LINKS.forEach(([a, b], i) => {
    const at = (k: number) => {
      const p = normalize(add(scale(NODES[a], 1 - k), scale(NODES[b], k)));
      return scale(apply(matrix, p), radius * (1 + 0.16 * Math.sin(Math.PI * k)));
    };
    for (let j = 0; j < 20; j++) {
      const part = [at(j / 20), at((j + 0.5) / 20), at((j + 1) / 20)];
      scene.stroke(part, alpha * arcs * (0.08 + 0.72 * front(part[1]) ** 2), 2.2, {rgb: [255, 110, 110]});
    }
    const pulse = at((time * 0.7 + i * 0.37) % 1);
    scene.particle(pulse, radius * 0.016, alpha * arcs * front(pulse), 4.5);
  });
}

// ---- 3. Floor --------------------------------------------------------------

/** An endless grid that runs toward the viewer, with a slow swell far out. */
export function floor(scene: Scene3D, time: number, {height = 1, speed = 2.4, alpha = 1, halfWidth = 13, far = 24, tilt = 0} = {}): void {
  const turn = rotZ(tilt);
  const near = 0.35 - scene.camera.zOffset;
  const at = (x: number, z: number): Vec3 =>
    apply(turn, [x, height - 0.16 * clamp01((z - 3) / 8) * (1 + Math.sin(x * 0.55 + z * 0.35 + time * 1.3)), z]);
  const fade = (z: number) => alpha * Math.pow(1 - clamp01((z - near) / (far - near)), 1.6) * 0.9;
  const step = far / 16;
  for (let x = -halfWidth; x <= halfWidth; x++) {
    const side = 1 - 0.55 * Math.abs(x / halfWidth);
    for (let i = 0; i < 16; i++) {
      // Shorter pieces up close, where perspective spreads them out.
      const z0 = near + far * Math.pow(i / 16, 1.8);
      const z1 = near + far * Math.pow((i + 1) / 16, 1.8);
      scene.stroke([at(x, z0), at(x, z1)], fade((z0 + z1) / 2) * side, 1.7, {halo: i < 11 ? 5 : 0});
    }
  }
  const rows = 26;
  const offset = (time * speed) % 1;
  for (let i = 0; i < rows; i++) {
    const z = Math.ceil(near) + i + 1 - offset;
    if (z <= near) continue;
    const line = Array.from({length: 27}, (_, k) => at(-halfWidth + k, z));
    scene.stroke(line, fade(z) * 0.95, 1.9, {halo: z < step * 8 ? 5 : 0});
  }
}
