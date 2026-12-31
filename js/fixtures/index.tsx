// Small compositions for src/render_tests.blood.
import { AbsoluteFill, Composition, registerRoot, useCurrentFrame } from "remotion";

const SIZE = { width: 320, height: 240, fps: 30 } as const;

// A new picture every 10 frames.
const Steps = () => <AbsoluteFill style={{ backgroundColor: `rgb(${Math.floor(useCurrentFrame() / 10) * 20}, 0, 0)` }} />;

const Throws = () => {
  const frame = useCurrentFrame();
  if (frame === 40) throw new Error("boom at 40");
  return <AbsoluteFill style={{ backgroundColor: `rgb(${frame}, 0, 0)` }} />;
};

registerRoot(() => (
  <>
    <Composition id="Steps" component={Steps} durationInFrames={95} {...SIZE} />
    <Composition id="Throws" component={Throws} durationInFrames={90} {...SIZE} />
  </>
));
