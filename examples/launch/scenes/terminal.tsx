import {Circle, Node, Rect, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, floor} from '../lib/mesh3d';
import {C, SERIF, Void, flash, inOut, marks, mix, mono, outExpo, play, shake, slam, span, text} from '../lib/ui';
import {ACT, COMMAND, KEYSTROKES, TERMINAL} from '../timeline';

const LENGTH = ACT.closing - ACT.terminal;
/** JetBrains Mono is 0.6 em wide. */
const SIZE = 42;
const ADVANCE = 0.6 * SIZE;
const OLD = 'npx remotion render';
const LEFT = -780;

export default makeScene2D(function* (view) {
  yield* play(view, LENGTH, t => {
    const typed = KEYSTROKES.filter(at => at <= t + 1e-6).length;
    const strike = outExpo(span(t, TERMINAL.strike, 0.3));
    const up = inOut(span(t, TERMINAL.punch - 0.2, 0.4));
    const punch = slam(t, TERMINAL.punch, 1.3);
    const [dx, dy] = shake(t, TERMINAL.punch, 30);
    const typing = typed > 0 && typed < COMMAND.length;
    const cursor = typing || Math.floor(t * 4) % 2 === 0;
    const scene = new Scene3D({fov: 58, zOffset: 1.2, y: 60});
    floor(scene, t + 10, {height: 1.3, alpha: mix(0.12, 0.75, up), speed: 1.6});
    const name = COMMAND.slice(0, Math.min(typed, 10));
    return (
      <>
        <Void y={mix(0, 200, up)} radius={950} strength={mix(0.28, 0.55, up)} />
        {scene.nodes()}
        <Node x={dx} y={dy}>
          <Node y={mix(0, -210, up)} scale={mix(1.0, 0.94, up)}>
            <Rect size={[1720, 360]} radius={18} fill={'#0d0407'} stroke={'#5a1420'} lineWidth={2} shadowColor={'rgba(255,20,50,0.35)'} shadowBlur={60} />
            {['#ff2b45', '#7a1626', '#3d0d15'].map((fill, i) => <Circle x={-815 + i * 34} y={-140} size={16} fill={fill} />)}
            {mono('~/hgb', {y: -140, size: 22, fill: C.ash})}
            <Node y={-35}>
              {mono('$', {x: LEFT, anchor: -1, size: SIZE, fill: C.ash})}
              {mono(OLD, {x: LEFT + 2 * ADVANCE, anchor: -1, size: SIZE, fill: C.bone, opacity: mix(1, 0.45, strike)})}
              <Rect x={LEFT + 2 * ADVANCE - 10 + (strike * (OLD.length * ADVANCE + 20)) / 2} y={2} size={[strike * (OLD.length * ADVANCE + 20), 7]} fill={C.blood} shadowColor={'rgba(255,30,60,1)'} shadowBlur={22} />
            </Node>
            <Node y={65} opacity={span(t, TERMINAL.type - 0.1, 0.05)}>
              {mono('$', {x: LEFT, anchor: -1, size: SIZE, fill: C.ash})}
              {name && mono(name, {x: LEFT + 2 * ADVANCE, anchor: -1, size: SIZE, weight: 700, fill: C.blood, glow: 24})}
              {typed > 10 && mono(COMMAND.slice(11, typed) || ' ', {x: LEFT + 13 * ADVANCE, anchor: -1, size: SIZE, fill: C.bone})}
              {cursor && <Rect x={LEFT + (2.5 + typed) * ADVANCE + 3} y={2} size={[ADVANCE, SIZE * 1.2]} fill={C.blood} shadowColor={'rgba(255,30,60,1)'} shadowBlur={36} />}
            </Node>
          </Node>
          <Node y={215} scale={punch.scale} opacity={punch.opacity}>
            {text('this video was', {y: -80, size: 150, weight: 700, font: SERIF, fill: C.bone, glow: 20})}
            {text('rendered by hgb.', {y: 85, size: 190, weight: 700, font: SERIF, fill: C.blood, glow: 55})}
          </Node>
        </Node>
        {marks(C.blood, ACT.terminal, t, 'ONE COMMAND')}
        {flash(t, TERMINAL.punch, '#ff5a68', 0.6)}
      </>
    );
  });
});
