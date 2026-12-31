import {Circle, makeScene2D} from '@motion-canvas/2d';
import {waitFor} from '@motion-canvas/core';

/** The same dashed circle twice; the right one is upside down. The last dash is cut short. */
export default makeScene2D(function* (view) {
  view.fill('#000000');
  const ring = {size: 400, stroke: '#ffffff', lineWidth: 10, lineDash: [100, 100]};
  view.add(
    <>
      <Circle {...ring} x={-400} />
      <Circle {...ring} x={400} scale={[1, -1]} />
    </>,
  );
  yield* waitFor(20 / 30);
});
