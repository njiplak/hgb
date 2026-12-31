// A clip with a badge, a level meter, a lower third and captions on top: what a demo or a short looks
// like in practice. The media files are not in Git; `bun bench.mjs --media` in the repository root
// makes them in public/generated/.
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  interpolate,
  OffthreadVideo,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { FONT_FAMILY } from "../fonts";

export const MEDIA_OVERLAY_FRAMES = 300;

const RED = "#ff3b4e";
const GOLD = "#ffd166";
const PANEL = "rgba(13, 17, 32, 0.88)";

const clamp = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
} as const;

const Check: React.FC<{ turn: number }> = ({ turn }) => (
  <svg width={64} height={64} viewBox="0 0 24 24">
    <circle cx={12} cy={12} r={11} fill={RED} />
    <circle
      cx={12}
      cy={12}
      r={8.6}
      fill="none"
      stroke="#ffffff"
      strokeOpacity={0.55}
      strokeWidth={1}
      strokeDasharray="3 2.4"
      transform={`rotate(${turn} 12 12)`}
    />
    <path
      d="M7.6 12.4l3 3 5.8-6.4"
      fill="none"
      stroke="#ffffff"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const Badge: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame: frame - 4, fps, config: { damping: 16 } });
  return (
    <div
      style={{
        position: "absolute",
        left: 64,
        top: 56,
        display: "flex",
        alignItems: "center",
        gap: 28,
        padding: 20,
        borderRadius: 36,
        backgroundColor: PANEL,
        opacity: Math.min(1, enter),
        transform: `translateY(${(1 - enter) * -80}px)`,
      }}
    >
      <Img
        src={staticFile("generated/badge.png")}
        style={{ width: 132, height: 132, objectFit: "cover", borderRadius: 24 }}
      />
      <div>
        <div style={{ fontSize: 40, fontWeight: 800, color: "#ffffff" }}>
          Release notes
        </div>
        <div style={{ fontSize: 28, color: "#b9c2dc", marginTop: 6 }}>
          Episode 2, video in video
        </div>
      </div>
      <Check turn={frame * 2} />
    </div>
  );
};

const BARS = 28;
const Waveform: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <div
      style={{
        position: "absolute",
        right: 64,
        top: 56,
        padding: 24,
        borderRadius: 36,
        backgroundColor: PANEL,
      }}
    >
      <svg width={500} height={124} viewBox="0 0 500 124">
        <circle
          cx={30}
          cy={62}
          r={12 + 4 * Math.sin(frame / 5)}
          fill={RED}
        />
        {Array.from({ length: BARS }, (_, i) => {
          const level =
            Math.abs(Math.sin(frame / 7 + i * 0.55) * Math.cos(frame / 11 - i * 0.31));
          const height = 10 + level * 100;
          return (
            <rect
              key={i}
              x={64 + i * 15.5}
              y={62 - height / 2}
              width={9}
              height={height}
              rx={4.5}
              fill={i / BARS < frame / MEDIA_OVERLAY_FRAMES ? GOLD : "#6f7ba3"}
            />
          );
        })}
      </svg>
    </div>
  );
};

const LowerThird: React.FC = () => {
  const frame = useCurrentFrame();
  const shown = interpolate(frame, [18, 42, 262, 284], [0, 1, 1, 0], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  return (
    <div
      style={{
        position: "absolute",
        left: 64,
        bottom: 236,
        display: "flex",
        opacity: shown,
        transform: `translateX(${(1 - shown) * -120}px)`,
      }}
    >
      <div style={{ width: 12, borderRadius: 6, backgroundColor: RED }} />
      <div
        style={{
          marginLeft: 16,
          padding: "22px 40px",
          borderRadius: 20,
          backgroundColor: "#ffffff",
          boxShadow: "0 16px 40px rgba(13, 17, 32, 0.3)",
        }}
      >
        <div style={{ fontSize: 46, fontWeight: 800, color: "#141a2e" }}>
          Rendered without a browser
        </div>
        <div style={{ fontSize: 30, color: "#475069", marginTop: 6 }}>
          One clip, one picture, two sounds
        </div>
      </div>
    </div>
  );
};

const LINES = [
  "This clip was decoded, not screenshotted",
  "The badge is a PNG with round corners",
  "The bars on the right are inline SVG",
  "And two tracks are mixed under it all",
];
const LINE_FRAMES = MEDIA_OVERLAY_FRAMES / LINES.length;

const Captions: React.FC = () => {
  const frame = useCurrentFrame();
  const line = Math.min(LINES.length - 1, Math.floor(frame / LINE_FRAMES));
  const at = frame - line * LINE_FRAMES;
  const words = LINES[line].split(" ");
  const step = (LINE_FRAMES - 15) / words.length;
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        height: 200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        columnGap: 18,
        backgroundColor: "#0d1120",
        fontSize: 58,
        fontWeight: 800,
      }}
    >
      {words.map((word, i) => {
        const start = i * step;
        const shown = interpolate(at, [start, start + 4], [0.25, 1], clamp);
        const active = at >= start && at < start + step;
        return (
          <span
            key={`${line}-${i}`}
            style={{
              display: "inline-block",
              opacity: shown,
              color: active ? GOLD : "#ffffff",
              transform: `translateY(${(1 - shown) * 12}px)`,
            }}
          >
            {word}
          </span>
        );
      })}
    </div>
  );
};

export const MediaOverlay: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: "#0d1120", fontFamily: FONT_FAMILY }}>
    <OffthreadVideo
      src={staticFile("generated/source-10s.mp4")}
      muted={false}
      volume={0.7}
      style={{ width: "100%", height: "100%", objectFit: "cover" }}
    />
    <Audio src={staticFile("generated/bgm-10s.wav")} volume={0.35} />
    <Badge />
    <Waveform />
    <LowerThird />
    <Captions />
  </AbsoluteFill>
);
