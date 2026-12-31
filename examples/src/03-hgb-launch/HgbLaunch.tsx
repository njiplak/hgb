import { AbsoluteFill, Sequence } from "remotion";
import { FONT_FAMILY } from "../fonts";
import { Closing } from "./Closing";
import { Frontends } from "./Frontends";
import { Holds } from "./Holds";
import { Pipelines } from "./Pipelines";
import { CHAPTER_FRAMES, COLOR, Wipe, WIPE_FRAMES } from "./theme";
import { Title } from "./Title";
import { Workflow } from "./Workflow";

const CHAPTERS = [Pipelines, Frontends, Holds, Workflow, Closing];

export const HgbLaunch: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: COLOR.night, fontFamily: FONT_FAMILY }}>
    <Sequence durationInFrames={CHAPTER_FRAMES + WIPE_FRAMES}>
      <Title />
    </Sequence>
    {CHAPTERS.map((Chapter, i) => (
      <Sequence
        key={i}
        from={(i + 1) * CHAPTER_FRAMES}
        durationInFrames={CHAPTER_FRAMES + WIPE_FRAMES}
      >
        <Wipe>
          <Chapter />
        </Wipe>
      </Sequence>
    ))}
  </AbsoluteFill>
);
