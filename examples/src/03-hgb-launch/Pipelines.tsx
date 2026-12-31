import { AbsoluteFill, Easing } from "remotion";
import { COLOR, Heading, rise, useProgress } from "./theme";

type Step = readonly [name: string, role: string];

const BROWSER: Step[] = [
  ["Node.js", "drives the render"],
  ["CDP", "carries browser commands"],
  ["Chromium", "lays out and paints the page"],
  ["Screenshots", "one image per frame"],
  ["FFmpeg", "encodes the images"],
];
const DIRECT: Step[] = [
  ["TSX", "bundled once with Bun"],
  ["QuickJS-NG", "runs your components"],
  ["Blood layout", "resolves flexbox and text"],
  ["Blood SIMD", "paints the pixels"],
  ["VideoToolbox", "encodes H.264 in hardware"],
];

const ROW = 88;
const DOT = 24;
const RAIL = ROW * 4;

const StepRow: React.FC<{ step: Step; delay: number; muted: string }> = ({
  step: [name, role],
  delay,
  muted,
}) => (
  <div
    style={{
      height: ROW,
      display: "flex",
      alignItems: "center",
      ...rise(useProgress(delay, delay + 16), 24),
    }}
  >
    <div style={{ width: 268, fontSize: 36, fontWeight: 600 }}>{name}</div>
    <div style={{ flex: 1, fontSize: 28, color: muted }}>{role}</div>
  </div>
);

const Card: React.FC<{ title: string; steps: Step[]; dark: boolean; left: number; delay: number }> = ({
  title,
  steps,
  dark,
  left,
  delay,
}) => {
  const rail = useProgress(delay + 14, delay + 64, Easing.inOut(Easing.cubic));
  const marker = useProgress(150, 230, Easing.inOut(Easing.cubic));
  const line = dark ? COLOR.nightLine : COLOR.paperLine;
  const accent = dark ? COLOR.blood : COLOR.paperText;

  return (
    <div
      style={{
        position: "absolute",
        left,
        top: 290,
        width: 816,
        height: 650,
        boxSizing: "border-box",
        padding: 52,
        borderRadius: 32,
        border: `2px solid ${dark ? COLOR.ink : line}`,
        backgroundColor: dark ? COLOR.ink : COLOR.paperCard,
        color: dark ? COLOR.white : COLOR.ink,
        boxShadow: "0 20px 44px rgba(60, 30, 30, 0.12)",
        ...rise(useProgress(delay, delay + 20), 70),
      }}
    >
      <div style={{ fontSize: 48, fontWeight: 800, lineHeight: 1.2 }}>{title}</div>
      <div style={{ position: "relative", marginTop: 34, paddingLeft: 56 }}>
        <div
          style={{
            position: "absolute",
            left: DOT / 2 - 2,
            top: ROW / 2,
            width: 4,
            height: rail * RAIL,
            backgroundColor: line,
          }}
        />
        {steps.map(([name], i) => (
          <div
            key={name}
            style={{
              position: "absolute",
              left: 4,
              top: ROW / 2 - 8 + i * ROW,
              width: 16,
              height: 16,
              borderRadius: 8,
              backgroundColor: line,
              opacity: rail * 4 >= i ? 1 : 0,
            }}
          />
        ))}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: ROW / 2 - DOT / 2,
            width: DOT,
            height: DOT,
            borderRadius: DOT / 2,
            backgroundColor: accent,
            opacity: useProgress(138, 148),
            transform: `translateY(${marker * RAIL}px)`,
          }}
        />
        {steps.map((step, i) => (
          <StepRow
            key={step[0]}
            step={step}
            delay={delay + 16 + i * 11}
            muted={dark ? COLOR.nightText : COLOR.paperText}
          />
        ))}
      </div>
    </div>
  );
};

export const Pipelines: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: COLOR.paper }}>
    <Heading title="Two ways from TSX to MP4" color={COLOR.ink} />
    <Card title="Headless browser" steps={BROWSER} dark={false} left={120} delay={26} />
    <Card title="hgb" steps={DIRECT} dark left={984} delay={58} />
  </AbsoluteFill>
);
