import {Rect, Txt, makeScene2D} from '@motion-canvas/2d';
import {createRef, waitFor} from '@motion-canvas/core';

/** Holds for 10 frames, moves for 10, holds for 10. */
export default makeScene2D(function* (view) {
  view.fill('#101820');
  const box = createRef<Rect>();
  view.add(
    <>
      <Rect ref={box} x={-300} size={200} fill={'#ff7a59'} radius={20} />
      <Txt text={'a ≠ b'} y={300} fontFamily={'STIX Two Text'} fontSize={80} fill={'white'} />
      <Txt text={'First line\nsecond line.'} y={-300} fontFamily={'JetBrains Mono'} fontSize={40} fill={'white'} />
    </>,
  );
  yield* waitFor(10 / 30);
  yield* box().x(300, 10 / 30);
  yield* waitFor(10 / 30);
});
