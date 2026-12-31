import {
  AbsoluteFill,
  type CalculateMetadataFunction,
  Easing,
  interpolate,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { FONT_FAMILY } from "../fonts";
import { type Slide, SLIDES } from "./slides";

export type SlidesCaptionsProps = { durationInSeconds: number };

// Timing within one slide. Nothing may animate from HOLD_START onwards: frames
// HOLD_START..SLIDE_FRAMES-1 are deliberately identical.
export const SLIDE_FRAMES = 100;
export const HOLD_START = 48;
const ENTER_FRAMES = 16;
const CAPTION_START = 12;
const WORD_FADE = 2;

const clamp = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
} as const;

export const slidesMetadata: CalculateMetadataFunction<SlidesCaptionsProps> = ({
  props,
}) => ({ durationInFrames: Math.round(props.durationInSeconds * 30) });

const useEnter = (delay: number) =>
  interpolate(useCurrentFrame(), [delay, delay + ENTER_FRAMES], [0, 1], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });

const bodyStyle: React.CSSProperties = {
  fontSize: 42,
  lineHeight: 1.5,
  color: "#475069",
};

const SlideBody: React.FC<{ slide: Slide }> = ({ slide }) => {
  switch (slide.kind) {
    case "text":
      return <div style={{ ...bodyStyle, maxWidth: 1360 }}>{slide.body}</div>;
    case "columns":
      return (
        <div style={{ display: "flex", gap: 40 }}>
          {slide.columns.map((column) => (
            <div
              key={column.heading}
              style={{
                flex: 1,
                padding: 40,
                borderRadius: 28,
                backgroundColor: "#ffffff",
                border: "2px solid #d9deea",
              }}
            >
              <div style={{ fontSize: 44, fontWeight: 600 }}>
                {column.heading}
              </div>
              <div style={{ ...bodyStyle, fontSize: 32, marginTop: 16 }}>
                {column.body}
              </div>
            </div>
          ))}
        </div>
      );
    case "tags":
      return (
        <div style={{ display: "flex", gap: 80, alignItems: "center" }}>
          <div style={{ ...bodyStyle, flex: 1 }}>{slide.body}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 20, flex: 1 }}>
            {slide.tags.map((tag) => (
              <div
                key={tag}
                style={{
                  padding: "16px 32px",
                  borderRadius: 40,
                  fontSize: 34,
                  fontWeight: 600,
                  color: "#2447c5",
                  backgroundColor: "#dfe6ff",
                }}
              >
                {tag}
              </div>
            ))}
          </div>
        </div>
      );
  }
};

const Captions: React.FC<{ text: string }> = ({ text }) => {
  const frame = useCurrentFrame();
  const words = text.split(" ");
  const step = (HOLD_START - CAPTION_START) / words.length;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "center",
        columnGap: 16,
        fontSize: 48,
        fontWeight: 600,
        color: "#ffffff",
      }}
    >
      {words.map((word, i) => {
        const start = CAPTION_START + i * step;
        const shown = interpolate(frame, [start, start + WORD_FADE], [0, 1], clamp);
        const active = frame >= start && frame < start + step;
        return (
          <span
            key={i}
            style={{
              display: "inline-block",
              opacity: shown,
              color: active ? "#ffd166" : "#ffffff",
              transform: `translateY(${(1 - shown) * 14}px)`,
            }}
          >
            {word}
          </span>
        );
      })}
    </div>
  );
};

const SlideView: React.FC<{ slide: Slide; index: number; total: number }> = ({
  slide,
  index,
  total,
}) => {
  const heading = useEnter(0);
  const body = useEnter(8);
  // Advances one step as each slide enters, then rests so the hold is static.
  const progress = (index + heading) / total;

  return (
    <AbsoluteFill>
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: 48,
          padding: "60px 140px",
        }}
      >
        <div
          style={{
            opacity: heading,
            transform: `translateX(${(1 - heading) * -60}px)`,
          }}
        >
          <div style={{ fontSize: 34, fontWeight: 600, color: "#2447c5" }}>
            {slide.kicker}
          </div>
          <div
            style={{
              fontSize: 88,
              fontWeight: 800,
              lineHeight: 1.15,
              marginTop: 12,
            }}
          >
            {slide.title}
          </div>
        </div>
        <div
          style={{
            opacity: body,
            transform: `translateY(${(1 - body) * 40}px)`,
          }}
        >
          <SlideBody slide={slide} />
        </div>
      </div>
      <div
        style={{
          height: 170,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "#141a2e",
        }}
      >
        <Captions text={slide.caption} />
      </div>
      <div style={{ height: 10, backgroundColor: "#2b3454" }}>
        <div
          style={{
            height: "100%",
            width: `${progress * 100}%`,
            backgroundColor: "#ffd166",
          }}
        />
      </div>
    </AbsoluteFill>
  );
};

export const SlidesCaptions: React.FC<SlidesCaptionsProps> = () => {
  const { durationInFrames } = useVideoConfig();
  const total = Math.ceil(durationInFrames / SLIDE_FRAMES);

  return (
    <AbsoluteFill
      style={{
        backgroundColor: "#f4f6fb",
        color: "#141a2e",
        fontFamily: FONT_FAMILY,
      }}
    >
      {Array.from({ length: total }, (_, i) => (
        <Sequence key={i} from={i * SLIDE_FRAMES} durationInFrames={SLIDE_FRAMES}>
          <SlideView slide={SLIDES[i % SLIDES.length]} index={i} total={total} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};
