import {
  AbsoluteFill,
  Easing,
  interpolate,
  Sequence,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { FONT_FAMILY } from "../fonts";

const clamp = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
} as const;

const CARDS = [
  { title: "Interpolate", body: "Map frames to values", color: "#ff7a59" },
  { title: "Spring", body: "Physics-based easing", color: "#ffc857" },
  { title: "Sequence", body: "Shift time per layer", color: "#4fd1c5" },
];

const Title: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 200 } });

  return (
    <div
      style={{
        position: "absolute",
        left: 160,
        top: 170,
        opacity: enter,
        transform: `translateY(${interpolate(enter, [0, 1], [60, 0])}px)`,
      }}
    >
      <div style={{ fontSize: 148, fontWeight: 800, lineHeight: 1.1 }}>
        Hello, Motion
      </div>
      <div style={{ fontSize: 44, color: "#b9c3e6", marginTop: 16 }}>
        Every pixel is a function of the frame number.
      </div>
    </div>
  );
};

const Card: React.FC<(typeof CARDS)[number]> = ({ title, body, color }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 12, mass: 0.8 } });
  const float = Math.sin(frame / 18) * 8;

  return (
    <div
      style={{
        width: 500,
        height: 340,
        boxSizing: "border-box",
        padding: 44,
        borderRadius: 36,
        backgroundColor: "#1c2550",
        border: "2px solid #34407a",
        boxShadow: "0 24px 48px rgba(0, 0, 0, 0.35)",
        opacity: interpolate(frame, [0, 10], [0, 1], clamp),
        transform: `translateY(${(1 - enter) * 220 + float}px) scale(${0.8 + enter * 0.2})`,
      }}
    >
      <div
        style={{
          width: 88,
          height: 88,
          borderRadius: 24,
          backgroundColor: color,
          transform: `rotate(${interpolate(enter, [0, 1], [-90, 0])}deg)`,
        }}
      />
      <div style={{ fontSize: 52, fontWeight: 600, marginTop: 40 }}>
        {title}
      </div>
      <div style={{ fontSize: 32, color: "#b9c3e6", marginTop: 10 }}>
        {body}
      </div>
    </div>
  );
};

const Underline: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <div
      style={{
        position: "absolute",
        left: 160,
        top: 940,
        height: 12,
        borderRadius: 6,
        width: interpolate(frame, [0, 45], [0, 1600], {
          ...clamp,
          easing: Easing.inOut(Easing.cubic),
        }),
        backgroundImage: "linear-gradient(90deg, #ff7a59, #ffc857, #4fd1c5)",
      }}
    />
  );
};

export const HelloMotion: React.FC = () => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const angle = interpolate(frame, [0, durationInFrames - 1], [120, 160]);

  return (
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${angle}deg, #0b1026 0%, #2a1f5c 100%)`,
        color: "#ffffff",
        fontFamily: FONT_FAMILY,
      }}
    >
      <Sequence layout="none">
        <Title />
      </Sequence>
      {CARDS.map((card, i) => (
        <Sequence key={card.title} from={25 + i * 10} layout="none">
          <div style={{ position: "absolute", left: 160 + i * 550, top: 530 }}>
            <Card {...card} />
          </div>
        </Sequence>
      ))}
      <Sequence from={70} layout="none">
        <Underline />
      </Sequence>
    </AbsoluteFill>
  );
};
