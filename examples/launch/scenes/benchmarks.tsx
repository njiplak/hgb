import {Circle, Line, Node, Rect, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, floor} from '../lib/mesh3d';
import {C, SANS, SERIF, Fill, Void, clamp01, flash, glitch, marks, mix, mono, outCubic, outExpo, play, shake, slam, span, text} from '../lib/ui';
import {ACT, DROP} from '../timeline';

// Medians from examples/baseline/comparison.json, rounded as in the README.
const COLD = {remotion: 3.26, warm: 1.05, hgb: 0.03};
const RENDER = {remotion: 18.52, tenCores: 12.41, hgb: 6.75, vfr: 5.66};
const MEMORY = {tree: 2402, largest: 750, hgb: 161, encoder: 21};
/** Installed sizes, not benchmark results. The first is a lower bound. */
const SIZE = {remotion: 250, hgb: 3.0};

interface Look { bg: string; ink: string; soft: string; accent: string; dim: string; hgb: boolean }
const PAPER: Look = {bg: C.white, ink: C.ink, soft: '#6d655e', accent: C.orange, dim: '#e4dfd6', hgb: false};
const INVERTED: Look = {bg: C.crimson, ink: C.black, soft: C.black, accent: C.white, dim: '#a81428', hgb: false};
const BLOOD: Look = {bg: C.void, ink: C.bone, soft: '#e2a6aa', accent: C.blood, dim: '#2c0b12', hgb: true};

/** `t` counts from the start of the drop, `s` from the moment this side appears. */
type Panel = (look: Look, t: number, s: number) => any;

const count = (value: number, s: number) => (value * outCubic(span(s, 0, 0.8))).toFixed(2);
const headline = (value: string, look: Look, s: number, x: number, y: number, size: number) => {
  const {scale, opacity} = look.hgb ? slam(s, 0, 1.3) : {scale: 1, opacity: 1};
  // Scaled around the left edge, so that the number never leaves its column.
  return (
    <Node x={x} y={y} scale={scale} opacity={opacity}>
      {text(value, {anchor: -1, size, weight: look.hgb ? 700 : 800, font: look.hgb ? SERIF : SANS, fill: look.hgb ? C.blood : look.ink, glow: look.hgb ? 42 : 0})}
    </Node>
  );
};
const LEFT = -820;

const bundle: Panel = (look, t, s) => {
  const [cx, cy, r] = [470, 0, 330];
  const seconds = look.hgb ? COLD.hgb : COLD.remotion;
  // One turn of the clock is Remotion's 3.26 s, on both sides.
  const angle = 360 * (seconds / COLD.remotion) * (look.hgb ? 1 : outCubic(span(s, 0.05, 1.05)));
  return (
    <>
      {mono(look.hgb ? 'hgb' : 'Remotion, no webpack cache', {x: LEFT, y: -230, anchor: -1, size: 34, fill: look.soft})}
      {headline(look.hgb ? '0.03 s' : `${count(COLD.remotion, s)} s`, look, s, LEFT, -40, 280)}
      {look.hgb && text('109×', {x: LEFT, y: 170, anchor: -1, size: 110, weight: 900, opacity: span(s, 0.4, 0.1)})}
      {look.hgb && mono('a warm cache takes Remotion 1.05 s', {x: LEFT, y: 265, anchor: -1, size: 27, fill: look.soft, plate: look.hgb, opacity: span(s, 0.6, 0.2)})}
      <Node x={cx} y={cy}>
        <Circle size={2 * r} fill={look.dim} />
        {Array.from({length: 60}, (_, i) => {
          const a = (i / 60) * 2 * Math.PI;
          const long = i % 5 === 0;
          const [c, d] = [Math.sin(a), -Math.cos(a)];
          return <Line points={[[c * (r + 16), d * (r + 16)], [c * (r + (long ? 44 : 28)), d * (r + (long ? 44 : 28))]]} stroke={look.hgb ? '#7a1626' : look.ink} lineWidth={long ? 5 : 2.5} />;
        })}
        {look.hgb && <Circle size={2 * r} rotation={-90} startAngle={0} endAngle={angle} closed stroke={'rgba(255,43,69,0.35)'} lineWidth={16} lineJoin={'round'} />}
        <Circle size={2 * r} rotation={-90} startAngle={0} endAngle={Math.min(359.99, angle)} closed fill={look.accent} stroke={look.accent} lineWidth={look.hgb ? 4 : 0} />
        <Circle size={26} fill={look.ink} />
      </Node>
    </>
  );
};

/** One block per second of video. Progress is the real ratio at the moment hgb is done. */
function lane(y: number, name: string, seconds: number, clock: number, fill: string, look: Look, bright: boolean) {
  const [blocks, pitch] = [60, 1640 / 60];
  const done = Math.floor(blocks * clamp01(clock / seconds) + 1e-6);
  return (
    <Node y={y}>
      {mono(name, {x: LEFT, y: -46, anchor: -1, size: 26, plate: look.hgb, fill: bright ? look.ink : look.soft})}
      {mono(`${Math.round((done / blocks) * 100)}%`, {x: -LEFT, y: -46, anchor: 1, size: 26, plate: look.hgb, fill: bright ? look.ink : look.soft})}
      {Array.from({length: blocks}, (_, i) => (
        <Rect x={LEFT + pitch * (i + 0.5)} size={[pitch - 6, bright ? 62 : 44]} radius={3} fill={i < done ? fill : look.dim} />
      ))}
      {bright && done > 0 && <Rect x={LEFT + (pitch * done) / 2} size={[pitch * done, 62]} fill={'rgba(255,43,69,0.12)'} shadowColor={'rgba(255,30,60,0.9)'} shadowBlur={50} />}
    </Node>
  );
}
const render: Panel = (look, t, s) => {
  if (!look.hgb) {
    const clock = RENDER.hgb * 0.62 * span(s, 0, DROP.hit);
    return (
      <>
        {mono('Remotion, 60 s of 1080p30', {x: LEFT, y: -350, anchor: -1, size: 34, fill: look.soft})}
        {headline(`${count(RENDER.remotion, s)} s`, look, s, LEFT, -190, 230)}
        {headline(`${count(RENDER.tenCores, s)} s`, look, s, 120, -190, 230)}
        {mono('default, 5 tabs', {x: LEFT + 8, y: -50, anchor: -1, size: 30, fill: look.accent, weight: 700})}
        {mono('10 tabs, every core', {x: 128, y: -50, anchor: -1, size: 30, fill: look.accent, weight: 700})}
        {lane(140, 'default', RENDER.remotion, clock, look.accent, look, false)}
        {lane(300, '10 tabs', RENDER.tenCores, clock, look.accent, look, false)}
      </>
    );
  }
  const clock = RENDER.hgb * mix(0.62, 1, outExpo(span(s, 0, 0.7)));
  return (
    <>
      {mono('hgb, same video', {x: LEFT, y: -400, anchor: -1, size: 34, fill: look.soft})}
      {headline('6.75 s', look, s, LEFT, -240, 270)}
      <Node opacity={span(s, 0.4, 0.12)}>
        {text('2.7× vs default', {x: 120, y: -290, anchor: -1, size: 72, weight: 800})}
        {text('1.8× vs 10 tabs', {x: 120, y: -200, anchor: -1, size: 72, weight: 800})}
        {mono('5.66 s with --vfr-holds', {x: 124, y: -125, anchor: -1, size: 27, fill: look.soft, plate: look.hgb})}
      </Node>
      {lane(50, 'hgb', RENDER.hgb, clock, C.blood, look, true)}
      {lane(210, 'Remotion, 10 tabs', RENDER.tenCores, clock, '#a8491c', look, false)}
      {lane(350, 'Remotion, default', RENDER.remotion, clock, '#a8491c', look, false)}
    </>
  );
};

const footprint: Panel = (look, t, s) => {
  const pitch = 44;
  const cells = look.hgb ? Math.ceil(SIZE.hgb) : SIZE.remotion;
  const shown = look.hgb ? cells : Math.floor(cells * outCubic(span(s, 0, 0.85)));
  // On the blood side the cells fall in from where the full grid was.
  const fall = outExpo(span(s, 0, 0.5));
  return (
    <>
      {mono(look.hgb ? 'hgb, one file' : 'Chromium + Node + FFmpeg', {x: LEFT, y: -200, anchor: -1, size: 34, fill: look.soft})}
      {headline(look.hgb ? '3.0 MB' : '250+ MB', look, s, LEFT, -20, look.hgb ? 270 : 216)}
      {mono(look.hgb ? 'Bun, which bundles the .ts, is not counted' : 'installed on disk', {x: LEFT, y: 160, anchor: -1, size: 27, fill: look.soft, plate: look.hgb, opacity: span(s, look.hgb ? 0.5 : 0.1, 0.2)})}
      <Node x={500}>
        {Array.from({length: 256}, (_, i) => {
          const x = ((i % 16) - 7.5) * pitch;
          const y = (Math.floor(i / 16) - 7.5) * pitch;
          return <Rect x={x} y={y} size={pitch - 7} radius={4} fill={!look.hgb && i < shown ? look.accent : look.dim} opacity={look.hgb ? 0.55 : 1} />;
        })}
        {look.hgb && Array.from({length: cells}, (_, i) => (
          <Rect
            x={mix((i - 1) * 260, (i - 7.5) * pitch, fall)} y={mix(200, -7.5 * pitch, fall)} size={(pitch - 7) * mix(4, 1, fall)} radius={4}
            fill={C.blood} shadowColor={'rgba(255,30,60,1)'} shadowBlur={45}
          />
        ))}
        {mono('1 cell = 1 MB', {x: 0, y: 390, size: 24, fill: look.soft, plate: look.hgb})}
      </Node>
    </>
  );
};

const memory: Panel = (look, t, s) => {
  // Areas are proportional: 2,402 MB is a square of 680 px.
  const side = (mb: number) => 680 * Math.sqrt(mb / MEMORY.tree);
  const [right, bottom] = [820, 350];
  const square = (mb: number, k: number, props: any) => {
    const size = side(mb) * k;
    return <Rect x={right - size / 2} y={bottom - size / 2} size={size} {...props} />;
  };
  const grow = outExpo(span(s, 0, 0.8));
  return (
    <>
      {mono(look.hgb ? 'hgb, peak memory' : 'Remotion, peak memory', {x: LEFT, y: -200, anchor: -1, size: 34, fill: look.soft})}
      {headline(look.hgb ? '161 MB' : '2,402 MB', look, s, LEFT, -20, look.hgb ? 270 : 196)}
      {mono(look.hgb ? '+ 21 MB in the VideoToolbox encoder' : 'process tree; largest process 750 MB', {x: LEFT, y: 160, anchor: -1, size: 27, fill: look.soft, plate: look.hgb, opacity: span(s, look.hgb ? 0.4 : 0.1, 0.2)})}
      {look.hgb ? (
        <>
          {square(MEMORY.tree, 1, {stroke: '#7a1626', lineWidth: 2.5, lineDash: [12, 10]})}
          {mono('2,402 MB', {x: right - 660, y: bottom - 652, anchor: -1, size: 24, fill: '#b5555f'})}
          {square(MEMORY.hgb, mix(1.9, 1, outExpo(span(s, 0, 0.5))), {fill: C.blood, shadowColor: 'rgba(255,30,60,1)', shadowBlur: 70})}
          <Rect x={right - side(MEMORY.hgb) - 14 - side(MEMORY.encoder) / 2} y={bottom - side(MEMORY.encoder) / 2} size={side(MEMORY.encoder)} fill={'#ff8d8d'} opacity={span(s, 0.4, 0.15)} />
        </>
      ) : (
        <>
          {square(MEMORY.tree, grow, {fill: look.accent})}
          {square(MEMORY.largest, grow, {fill: look.ink, opacity: 0.9})}
          {mono('750 MB', {x: right - side(MEMORY.largest) + 22, y: bottom - side(MEMORY.largest) + 34, anchor: -1, size: 26, fill: look.bg, opacity: span(s, 0.6, 0.1)})}
          {mono('2,402 MB', {x: right - 658, y: bottom - 644, anchor: -1, size: 26, fill: look.ink, weight: 700, opacity: span(s, 0.6, 0.1)})}
        </>
      )}
      {mono('areas to scale', {x: right, y: bottom + 34, anchor: 1, size: 22, fill: look.soft, plate: look.hgb})}
    </>
  );
};

const DROPS: {title: string; panel: Panel}[] = [
  {title: '1/4  COLD BUNDLE', panel: bundle},
  {title: '2/4  60 s RENDER', panel: render},
  {title: '3/4  FOOTPRINT', panel: footprint},
  {title: '4/4  MEMORY', panel: memory},
];

function side(index: number, look: Look, t: number) {
  const {title, panel} = DROPS[index];
  const act = ACT.benchmarks + index * DROP.length;
  const s = look.hgb ? Math.max(0, t - DROP.hit) : t;
  const [dx, dy] = look.hgb ? shake(t, DROP.hit, 30) : [0, 0];
  let backdrop: any = <Fill color={look.bg} />;
  if (look.hgb) {
    const scene = new Scene3D({fov: 58, zOffset: 1.2, y: 120});
    floor(scene, act + t, {height: 1.3, alpha: 0.3, speed: 2.6});
    backdrop = <><Void x={-420} radius={900} strength={0.42} />{scene.nodes()}</>;
  }
  return (
    <>
      {backdrop}
      <Node x={dx} y={dy}>{panel(look, t, s)}</Node>
      {marks(look.hgb ? C.blood : look.ink, act, t, title)}
      {mono('Apple M5, medians; comparison.json', {x: -844, y: 474, anchor: -1, size: 20, fill: look.hgb ? C.blood : look.ink, plate: look.hgb, opacity: index === 2 ? 0 : 0.75})}
    </>
  );
}

export default makeScene2D(function* (view) {
  yield* play(view, DROP.length * DROP.count, time => {
    const index = Math.min(DROP.count - 1, Math.floor(time / DROP.length + 1e-6));
    const t = time - index * DROP.length;
    if (t < DROP.glitch - 1e-6) return <>{side(index, PAPER, t)}{flash(t, 0, '#ffffff', 0.7)}</>;
    if (t < DROP.hit - 1e-6) {
      return glitch(time, index * DROP.length + DROP.glitch, index * DROP.length + DROP.hit,
        () => side(index, PAPER, t), () => side(index, BLOOD, DROP.hit + 0.1), () => side(index, INVERTED, t));
    }
    return <>{side(index, BLOOD, t)}{flash(t, DROP.hit)}</>;
  });
});
