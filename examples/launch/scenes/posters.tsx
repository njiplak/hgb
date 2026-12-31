import {Circle, Line, Node, Rect, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, globe, mul, rotX, rotY} from '../lib/mesh3d';
import {C, SERIF, Fill, Void, flash, marks, mix, mono, outExpo, play, shake, slam, span, text} from '../lib/ui';
import {ACT, POSTER, WORDS} from '../timeline';

const LENGTH = ACT.terminal - ACT.posters;
const STAGES = [
  ['PARSE', 'QuickJS runs your scenes'],
  ['LAYOUT', 'flexbox and text, native'],
  ['RASTER', 'SIMD vector painting on the CPU'],
  ['ENCODE', 'H.264 and AAC, by macOS'],
];

/** Centers of the stages when all four share a line with even gaps. */
const WORD_X = [-686, -270, 179, 637];

/** Runs from 0 to 1 over the first frames of a poster. */
const enter = (t: number) => outExpo(span(t, 0, 0.35));

const POSTERS: {bg: string; ink: string; draw: (t: number) => any}[] = [
  {
    bg: C.crimson, ink: C.cream,
    draw: t => (
      <>
        <Circle x={560} y={-250} size={mix(300, 760, enter(t))} fill={C.black} />
        {text('REMOTION', {x: mix(-960, -836, enter(t)), y: 200, anchor: -1, size: 330, weight: 900, fill: C.cream})}
        {mono('hgb render src/index.ts MyVideo -o out.mp4', {x: -820, y: 385, anchor: -1, size: 32, fill: C.cream})}
      </>
    ),
  },
  {
    bg: C.black, ink: C.crimson,
    draw: t => (
      <>
        {Array.from({length: 5}, (_, i) => <Rect x={900 - i * 88} y={0} size={[44, mix(0, 860, outExpo(span(t, i * 0.025, 0.3)))]} fill={i % 2 ? C.cream : C.crimson} />)}
        {text('MOTION', {x: mix(-960, -836, enter(t)), y: -130, anchor: -1, size: 310, weight: 900, fill: C.cream})}
        {text('CANVAS', {x: mix(-700, -836, enter(t)), y: 140, anchor: -1, size: 310, weight: 900, fill: C.crimson})}
        {mono('hgb render project.ts my-video -o out.mp4', {x: -820, y: 330, anchor: -1, size: 32, fill: C.cream})}
      </>
    ),
  },
  {
    bg: C.cobalt, ink: C.cream,
    draw: t => (
      <>
        <Rect x={640} y={-200} size={[640, 680]} fill={C.cream} rotation={mix(30, 12, enter(t))} />
        {text('ZERO', {x: -836, y: -190, anchor: -1, size: 330, weight: 900, fill: C.cream})}
        {text('CHROME', {x: mix(-960, -836, enter(t)), y: 130, anchor: -1, size: 370, weight: 900, fill: C.black})}
        <Rect x={-836 + 785 * outExpo(span(t, 0.12, 0.25))} y={140} size={[1570 * outExpo(span(t, 0.12, 0.25)), 34]} fill={C.crimson} />
        {mono('no browser anywhere in the pipeline', {x: -820, y: 370, anchor: -1, size: 32, fill: C.cream})}
      </>
    ),
  },
  {
    bg: C.cream, ink: C.black,
    draw: t => (
      <>
        <Circle x={660} y={-270} size={mix(620, 430, enter(t))} stroke={C.cobalt} lineWidth={90} />
        {text('ZERO', {x: -836, y: -190, anchor: -1, size: 330, weight: 900, fill: C.black})}
        {text('FFMPEG', {x: mix(-960, -836, enter(t)), y: 130, anchor: -1, size: 370, weight: 900, fill: C.crimson})}
        <Rect x={-836 + 738 * outExpo(span(t, 0.12, 0.25))} y={140} size={[1476 * outExpo(span(t, 0.12, 0.25)), 34]} fill={C.black} />
        {mono('VideoToolbox and AudioToolbox instead', {x: -820, y: 370, anchor: -1, size: 32, fill: C.black})}
      </>
    ),
  },
];

function world(t: number) {
  const since = t - WORDS.start;
  const pull = outExpo(span(t, WORDS.lockup, 0.8));
  const scene = new Scene3D({fov: 45, zOffset: mix(3.7, 3.1, outExpo(span(since, 0, 0.7))) - 0.08 * since + 0.75 * pull});
  let spin = since * 0.7;
  for (let i = 0; i < WORDS.count; i++) spin += 0.45 * outExpo(span(since, i * WORDS.step, 0.5));
  globe(scene, since, mul(rotX(-0.38), rotY(spin)), {alpha: 0.95});
  const nodes = scene.nodes();
  const index = Math.min(WORDS.count - 1, Math.floor(since / WORDS.step + 1e-6));
  const at = WORDS.start + index * WORDS.step;
  const locked = t >= WORDS.lockup - 1e-6;
  const {scale, opacity} = slam(t, locked ? WORDS.lockup : at, 1.4, 0.35);
  const [dx, dy] = shake(t, locked ? WORDS.lockup : at, 18);
  return (
    <>
      <Void radius={820} strength={0.55} />
      <Node x={dx} y={dy}>
        <Node opacity={0.8}>{nodes}</Node>
        {locked ? (
          <Node scale={scale} opacity={opacity}>
            <Rect size={[1920, 230]} fill={'rgba(7,2,4,0.78)'} />
            {STAGES.map(([word], i) => text(word, {x: WORD_X[i], y: -14, size: 92, weight: 700, font: SERIF, fill: C.blood, glow: 26}))}
            {[-499, -42, 400].map(x => <Line points={[[x - 27, -14], [x + 27, -14]]} stroke={C.bone} lineWidth={5} endArrow arrowSize={18} />)}
            {mono('TypeScript in, MP4 out', {y: 72, size: 30, fill: '#f0c4c4'})}
          </Node>
        ) : (
          <Node scale={scale} opacity={opacity}>
            {text(STAGES[index][0], {size: 340, weight: 700, font: SERIF, fill: C.bone, glow: 80})}
            <Rect y={205} size={[860, 58]} radius={6} fill={'rgba(7,2,4,0.82)'} />
            {mono(STAGES[index][1], {y: 205, size: 32, fill: '#f0c4c4'})}
          </Node>
        )}
      </Node>
      {marks(C.blood, ACT.posters, t, locked ? 'PIPELINE' : `PIPELINE ${index + 1}/4`)}
      {flash(t, locked ? WORDS.lockup : at, '#ff5a68', 0.4)}
    </>
  );
}

export default makeScene2D(function* (view) {
  yield* play(view, LENGTH, t => {
    if (t >= WORDS.start - 1e-6) return world(t);
    const index = Math.floor(t / POSTER.cut + 1e-6);
    const {bg, ink, draw} = POSTERS[index];
    return <><Fill color={bg} />{draw(t - index * POSTER.cut)}{marks(ink, ACT.posters, t, index < 2 ? 'INPUT' : 'NOT NEEDED')}</>;
  });
});
