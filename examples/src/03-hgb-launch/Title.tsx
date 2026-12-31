import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import { CHAPTER_FRAMES, COLOR, Mark, rise, usePop, useProgress } from "./theme";

const PILLS = ["Blood 0.0.27", "QuickJS-NG", "SIMD 2D", "VideoToolbox"];

const Pill: React.FC<{ label: string; delay: number }> = ({ label, delay }) => (
  <div
    style={{
      padding: "18px 34px",
      borderRadius: 40,
      border: `2px solid ${COLOR.nightLine}`,
      backgroundColor: COLOR.nightCard,
      fontSize: 34,
      fontWeight: 600,
      ...rise(useProgress(delay, delay + 18), 30),
    }}
  >
    {label}
  </div>
);

export const Title: React.FC = () => {
  const frame = useCurrentFrame();
  const name = usePop(6);
  const angle = interpolate(frame, [0, CHAPTER_FRAMES], [115, 165]);

  return (
    <AbsoluteFill
      style={{
        backgroundImage: `linear-gradient(${angle}deg, ${COLOR.night} 0%, #2b1019 60%, #4d1220 100%)`,
        color: COLOR.white,
      }}
    >
      <div
        style={{
          position: "absolute",
          left: 112,
          top: 170,
          fontSize: 340,
          fontWeight: 800,
          lineHeight: 1.1,
          opacity: useProgress(4, 14),
          transform: `translateY(${(1 - name) * 120}px)`,
        }}
      >
        hgb
      </div>
      <div
        style={{
          position: "absolute",
          left: 120,
          top: 590,
          width: 1060,
          fontSize: 60,
          fontWeight: 600,
          lineHeight: 1.3,
          ...rise(useProgress(32, 54)),
        }}
      >
        Programmatic video rendering in Blood — without a browser
      </div>
      <div style={{ position: "absolute", left: 120, top: 850, display: "flex", gap: 20 }}>
        {PILLS.map((label, i) => (
          <Pill key={label} label={label} delay={70 + i * 9} />
        ))}
      </div>
      <div style={{ position: "absolute", left: 1290, top: 270 }}>
        <Mark delay={14} angle={interpolate(frame, [0, CHAPTER_FRAMES], [-20, 45])} />
      </div>
    </AbsoluteFill>
  );
};
