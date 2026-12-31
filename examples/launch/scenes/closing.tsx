import {Node, blur, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, floor, globe, mul, ring, rotX, rotY} from '../lib/mesh3d';
import {C, SERIF, Void, flash, marks, mix, mono, outCubic, play, shake, slam, span, text} from '../lib/ui';
import {ACT} from '../timeline';

const LENGTH = ACT.end - ACT.closing;

export default makeScene2D(function* (view) {
  yield* play(view, LENGTH, t => {
    const back = outCubic(span(t, 0, 3.6));
    const scene = new Scene3D({fov: 45, zOffset: mix(1.9, 4.3, back), y: -70});
    globe(scene, t, mul(rotX(-0.35), rotY(1 + t * 0.35)), {alpha: 0.62, arcs: 0.8});
    [1.32, 1.5, 1.72].forEach((radius, i) =>
      ring(scene, [0, 0, 0], radius, mul(rotX(1.2 + 0.18 * i + 0.1 * Math.sin(t + i)), rotY(0.3 - 0.35 * i + 0.12 * t)), 0.75 - 0.18 * i, 2.6, 56));
    const ground = new Scene3D({fov: 58, zOffset: 1.2, y: 190});
    floor(ground, t + 20, {height: 1.2, alpha: 0.5 * back, speed: 0.9});
    const logo = slam(t, 0, 1.45, 0.7);
    const pulse = 60 + 18 * Math.sin(t * 6.28);
    const [dx, dy] = shake(t, 0, 24);
    return (
      <>
        <Void y={-60} radius={960} strength={0.55} />
        {ground.nodes()}
        <Node x={dx} y={dy}>
          {scene.nodes()}
          <Node y={232} scale={[1, -0.55]} filters={[blur(7)]} opacity={0.18}>
            {text('hgb', {size: 440, weight: 700, font: SERIF, fill: C.blood})}
          </Node>
          <Node y={-85} scale={logo.scale + 0.01 * t} opacity={logo.opacity}>
            {text('hgb', {size: 440, weight: 700, font: SERIF, fill: C.blood, glow: pulse})}
          </Node>
          {text('Video from code. No browser.', {y: 318, size: 68, weight: 800, opacity: span(t, 0.5, 0.2)})}
          {mono('MIT  ·  macOS Apple Silicon  ·  github.com/njiplak/hgb', {y: 400, size: 32, fill: '#f0c4c4', plate: true, opacity: span(t, 1, 0.25)})}
        </Node>
        {marks(C.blood, ACT.closing, t, 'hgb 0.1.0')}
        {flash(t, 0)}
      </>
    );
  });
});
