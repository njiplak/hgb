import {Node, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, hemoglobin, mul, rotX, rotY, rotZ} from '../lib/mesh3d';
import {C, SERIF, Void, flash, inOut, marks, mix, mono, outExpo, play, shake, slam, span, text} from '../lib/ui';
import {ACT, SLAMS} from '../timeline';

const LENGTH = ACT.benchmarks - ACT.hemoglobin;

export default makeScene2D(function* (view) {
  yield* play(view, LENGTH, t => {
    // The camera swings the cluster from right to left to center, one move per line.
    const swing = inOut(span(t, SLAMS[1] - 0.25, 0.5));
    const home = inOut(span(t, SLAMS[2] - 0.25, 0.5));
    const x = mix(mix(440, -440, swing), 0, home);
    const zoom = mix(12, 8.6, outExpo(span(t, 0, 1))) - 0.1 * t - 2.0 * home;
    const scene = new Scene3D({fov: 48, zOffset: zoom, x, y: 0}, [zoom - 1, zoom + 5.5]);
    // Each slam also kicks the spin.
    const spin = t * 0.75 + SLAMS.reduce((sum, at) => sum + 1.1 * outExpo(span(t, at, 0.9)), 0);
    hemoglobin(scene, t, mul(rotX(0.45 + 0.12 * Math.sin(t)), rotY(spin), rotZ(0.3)));
    const nodes = scene.nodes();

    const index = t < SLAMS[1] ? 0 : t < SLAMS[2] ? 1 : 2;
    const at = SLAMS[index];
    const {scale, opacity} = slam(t, at);
    const [dx, dy] = shake(t, at);
    return (
      <>
        <Void x={x} radius={860} strength={0.5} />
        <Node x={dx} y={dy}>
          {nodes}
          {index === 0 && (
            <Node x={-470} scale={scale} opacity={opacity}>
              {text('ONE', {y: -120, size: 270, weight: 900})}
              {text('BINARY', {y: 110, size: 218, weight: 900, fill: C.blood, glow: 30})}
              {mono('scripts, layout, raster, H.264 and AAC', {y: 262, size: 27, fill: '#e2a6aa'})}
            </Node>
          )}
          {index === 1 && (
            <Node x={450} scale={scale} opacity={opacity}>
              {text('3.0 MB', {y: -20, size: 290, weight: 700, font: SERIF, fill: C.blood, glow: 40})}
              {mono('the whole renderer', {y: 160, size: 30, fill: '#e2a6aa'})}
            </Node>
          )}
          {index === 2 && (
            <Node scale={scale} opacity={opacity}>
              {text('ZERO CHROME', {size: 256, weight: 900, fill: C.bone, glow: 60})}
            </Node>
          )}
        </Node>
        {marks(C.blood, ACT.hemoglobin, t, 'HEMOGLOBIN / 4 SUBUNITS / 4 HEMES')}
        {mono(`${scene.polygons} polygons, lit and depth-sorted per frame`, {x: -844, y: 474, anchor: -1, size: 20, fill: C.blood, plate: true, opacity: 0.75})}
        {flash(t, at, '#ff5a68', 0.5)}
      </>
    );
  });
});
