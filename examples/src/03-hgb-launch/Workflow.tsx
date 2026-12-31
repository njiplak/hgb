import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import { CHAPTER_FRAMES, clamp, COLOR, Heading, rise, useProgress } from "./theme";

const COMMANDS = [
  { verb: "guide", args: "", note: "Read the manual, offline" },
  { verb: "list", args: "examples/src/index.ts", note: "Find the compositions" },
  { verb: "still", args: "examples/src/index.ts HelloMotion 75 -o hello.png", note: "Check a single frame" },
  { verb: "render", args: "examples/src/index.ts HelloMotion -o hello.mp4", note: "Render the video" },
  { verb: "verify", args: "examples/src/index.ts", note: "Compare with reference PNGs" },
];
const FIRST = 40;
const STEP = 44;
const CHARS_PER_FRAME = 2;

const Command: React.FC<(typeof COMMANDS)[number] & { start: number; last: boolean }> = ({
  verb,
  args,
  note,
  start,
  last,
}) => {
  const frame = useCurrentFrame();
  const typed = Math.max(0, (frame - start) * CHARS_PER_FRAME);
  const parts = [
    { text: "hgb", color: COLOR.white, weight: 600 },
    { text: verb, color: COLOR.amber, weight: 600 },
    { text: args, color: COLOR.nightText, weight: 400 },
  ];
  const typedAt = start + `hgb ${verb} ${args}`.length / CHARS_PER_FRAME;
  const noted = useProgress(typedAt, typedAt + 10);
  const cursor = frame >= start && (last || frame < start + STEP);
  let offset = 0;

  return (
    <div style={{ height: 96, display: "flex", alignItems: "center", fontSize: 34 }}>
      <div style={{ width: 44, color: COLOR.blood, fontWeight: 600, opacity: frame >= start ? 1 : 0 }}>
        $
      </div>
      <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 12 }}>
        {parts.map(({ text, color, weight }) => {
          const shown = text.slice(0, Math.max(0, typed - offset));
          offset += text.length + 1;
          return shown ? (
            <div key={text} style={{ color, fontWeight: weight }}>
              {shown}
            </div>
          ) : null;
        })}
        {cursor ? <div style={{ width: 18, height: 38, backgroundColor: COLOR.white }} /> : null}
      </div>
      <div style={{ width: 440, fontSize: 30, color: COLOR.nightText, opacity: noted }}>{note}</div>
    </div>
  );
};

export const Workflow: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ backgroundColor: COLOR.bloodDeep, color: COLOR.white }}>
      <Heading title="The manual is in the binary" color={COLOR.white} />
      <div
        style={{
          position: "absolute",
          left: 120,
          top: 280,
          width: 1680,
          height: 640,
          boxSizing: "border-box",
          padding: "40px 60px",
          borderRadius: 32,
          backgroundColor: COLOR.night,
          boxShadow: "0 28px 60px rgba(30, 0, 5, 0.4)",
          ...rise(useProgress(16, 36), 80),
        }}
      >
        <div style={{ display: "flex", gap: 14, height: 20, marginBottom: 40 }}>
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: COLOR.nightLine }}
            />
          ))}
        </div>
        {COMMANDS.map((command, i) => (
          <Command
            key={command.verb}
            {...command}
            start={FIRST + i * STEP}
            last={i === COMMANDS.length - 1}
          />
        ))}
      </div>
      <div
        style={{
          position: "absolute",
          left: 120,
          top: 1000,
          width: 1680,
          height: 8,
          borderRadius: 4,
          backgroundColor: "#7a101c",
        }}
      >
        <div
          style={{
            width: `${interpolate(frame, [0, CHAPTER_FRAMES - 1], [0, 100], clamp)}%`,
            height: 8,
            borderRadius: 4,
            backgroundColor: COLOR.white,
          }}
        />
      </div>
    </AbsoluteFill>
  );
};
