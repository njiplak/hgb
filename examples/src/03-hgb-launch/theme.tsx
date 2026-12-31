import { AbsoluteFill, Easing, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export const CHAPTER_FRAMES = 300;
// Each chapter slides up over the previous one, which stays on screen meanwhile.
export const WIPE_FRAMES = 18;

export const COLOR = {
  night: "#140c10",
  nightCard: "#23171d",
  nightLine: "#47323b",
  nightText: "#c9b8bd",
  paper: "#f5f1ea",
  paperCard: "#ffffff",
  paperLine: "#ddd5ca",
  paperText: "#5f5257",
  ink: "#1c1216",
  white: "#fffaf5",
  blood: "#d92b3a",
  bloodDeep: "#9c1826",
  amber: "#f2b45c",
  sky: "#86bdf5",
} as const;

export const clamp = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
} as const;

/** 0 to 1 between two frames, eased, then exactly 1. */
export const useProgress = (
  from: number,
  to: number,
  easing: (t: number) => number = Easing.out(Easing.cubic),
) => interpolate(useCurrentFrame(), [from, to], [0, 1], { ...clamp, easing });

export const usePop = (delay: number) => {
  const { fps } = useVideoConfig();
  return spring({
    frame: useCurrentFrame() - delay,
    fps,
    config: { damping: 14, mass: 0.7 },
    durationInFrames: 40,
  });
};

export const rise = (progress: number, distance = 40): React.CSSProperties => ({
  opacity: progress,
  transform: `translateY(${(1 - progress) * distance}px)`,
});

/** Slides a full-frame scene up over whatever is below it. */
export const Wipe: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { height } = useVideoConfig();
  const enter = useProgress(0, WIPE_FRAMES, Easing.inOut(Easing.cubic));
  return (
    <AbsoluteFill style={{ transform: `translateY(${(1 - enter) * height}px)` }}>
      {children}
    </AbsoluteFill>
  );
};

export const Heading: React.FC<{ title: string; color: string }> = ({ title, color }) => (
  <div
    style={{
      position: "absolute",
      left: 120,
      top: 100,
      fontSize: 92,
      fontWeight: 800,
      lineHeight: 1.1,
      color,
      ...rise(useProgress(10, 30)),
    }}
  >
    {title}
  </div>
);

const DISCS = [
  { left: 0, top: 0, from: "#f0525c", to: "#b51c2b" },
  { left: 252, top: 0, from: "#c22535", to: "#7d1220" },
  { left: 252, top: 252, from: "#f0525c", to: "#b51c2b" },
  { left: 0, top: 252, from: "#c22535", to: "#7d1220" },
];

/** The hgb mark: hemoglobin's four subunits, each around one heme. */
export const Mark: React.FC<{ delay: number; angle: number }> = ({ delay, angle }) => {
  const pops = [usePop(delay), usePop(delay + 5), usePop(delay + 10), usePop(delay + 15)];
  return (
    <div
      style={{ position: "relative", width: 480, height: 480, transform: `rotate(${angle}deg)` }}
    >
      {DISCS.map((disc, i) => (
        <div
          key={i}
          style={{
            position: "absolute",
            left: disc.left,
            top: disc.top,
            width: 228,
            height: 228,
            borderRadius: 114,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            backgroundImage: `linear-gradient(135deg, ${disc.from}, ${disc.to})`,
            transform: `scale(${pops[i]})`,
          }}
        >
          <div style={{ width: 60, height: 60, borderRadius: 30, backgroundColor: COLOR.white }} />
        </div>
      ))}
    </div>
  );
};
