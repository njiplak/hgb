import { AbsoluteFill, Sequence } from "remotion";
import { COLOR, Heading, Mark, rise, useProgress, Wipe } from "./theme";

const CLOSING_START = 180;

const WORKS = [
  "Remotion sequences, springs and easing",
  "Flexbox, gradients, 2D transforms",
  "Motion Canvas signals and tweens",
  "Still frames and SSIM checks",
];
const LIMITS = [
  "macOS on Apple Silicon only",
  "A subset of CSS and React, inline styles",
  "No image, video or SVG elements",
  "H.264 in MP4 is the only output",
];

const Item: React.FC<{ text: string; filled: boolean; delay: number }> = ({ text, filled, delay }) => (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      gap: 24,
      height: 92,
      ...rise(useProgress(delay, delay + 16), 24),
    }}
  >
    <div
      style={{
        width: 20,
        height: 20,
        flexShrink: 0,
        boxSizing: "border-box",
        borderRadius: 10,
        border: `4px solid ${COLOR.blood}`,
        backgroundColor: filled ? COLOR.blood : COLOR.paperCard,
      }}
    />
    <div style={{ fontSize: 34 }}>{text}</div>
  </div>
);

const Column: React.FC<{ title: string; items: string[]; filled: boolean; delay: number }> = ({
  title,
  items,
  filled,
  delay,
}) => (
  <div style={{ flex: 1 }}>
    <div
      style={{ fontSize: 48, fontWeight: 800, lineHeight: 1.2, marginBottom: 28, ...rise(useProgress(delay, delay + 16), 24) }}
    >
      {title}
    </div>
    {items.map((text, i) => (
      <Item key={text} text={text} filled={filled} delay={delay + 8 + i * 6} />
    ))}
  </div>
);

const Scope: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: COLOR.paper, color: COLOR.ink }}>
    <Heading title="Know the scope before you start" color={COLOR.ink} />
    <div
      style={{
        position: "absolute",
        left: 120,
        top: 300,
        width: 1680,
        height: 600,
        boxSizing: "border-box",
        padding: 64,
        display: "flex",
        gap: 64,
        borderRadius: 32,
        border: `2px solid ${COLOR.paperLine}`,
        backgroundColor: COLOR.paperCard,
        boxShadow: "0 20px 44px rgba(60, 30, 30, 0.1)",
        ...rise(useProgress(18, 38), 70),
      }}
    >
      <Column title="What works today" items={WORKS} filled delay={34} />
      <div style={{ width: 2, backgroundColor: COLOR.paperLine }} />
      <Column title="Current limits" items={LIMITS} filled={false} delay={54} />
    </div>
  </AbsoluteFill>
);

const EndCard: React.FC = () => (
  <AbsoluteFill
    style={{
      backgroundImage: `linear-gradient(165deg, ${COLOR.night} 0%, #2b1019 60%, #4d1220 100%)`,
      color: COLOR.white,
    }}
  >
    <div
      style={{
        position: "absolute",
        left: 112,
        top: 230,
        fontSize: 340,
        fontWeight: 800,
        lineHeight: 1.1,
        ...rise(useProgress(10, 34), 80),
      }}
    >
      hgb
    </div>
    <div
      style={{
        position: "absolute",
        left: 120,
        top: 650,
        fontSize: 60,
        fontWeight: 600,
        ...rise(useProgress(24, 46)),
      }}
    >
      github.com/njiplak/hgb
    </div>
    <div
      style={{
        position: "absolute",
        left: 120,
        top: 750,
        fontSize: 40,
        color: COLOR.nightText,
        ...rise(useProgress(32, 54)),
      }}
    >
      MIT License
    </div>
    <div style={{ position: "absolute", left: 1266, top: 300 }}>
      <Mark delay={16} angle={45 * useProgress(16, 80)} />
    </div>
  </AbsoluteFill>
);

export const Closing: React.FC = () => (
  <AbsoluteFill>
    <Scope />
    <Sequence from={CLOSING_START}>
      <Wipe>
        <EndCard />
      </Wipe>
    </Sequence>
  </AbsoluteFill>
);
