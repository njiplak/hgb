import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import { CHAPTER_FRAMES, clamp, COLOR, Heading, rise, useProgress } from "./theme";

// The strip describes this chapter itself, so these numbers have to stay true:
// frames HOLD_START..HOLD_END-1 are identical, and every other frame differs
// from the one before it because the playhead moves.
export const HOLD_START = 180;
export const HOLD_END = 260;
const CATCH_UP = 285;

const FRAMES_PER_CELL = 5;
const CELL = 24;
const PITCH = 28;
const LEFT = 120;
const STRIP_TOP = 420;
const STRIP_HEIGHT = 150;
const CELLS = Array.from({ length: CHAPTER_FRAMES / FRAMES_PER_CELL }, (_, i) => i);

const BEATS = [
  { label: "Moving, 6.0 s", from: 0, color: COLOR.blood },
  { label: "Holding, 2.7 s", from: HOLD_START, color: COLOR.ink },
  { label: "Moving, 1.3 s", from: HOLD_END, color: COLOR.blood },
];

const NOTES = [
  { title: "Same frame, same bytes", body: "Every frame follows from its number, so equal pictures give equal scene data." },
  { title: "Painted once", body: "A scene that matches the one before it reuses the finished picture." },
  { title: "Your choice of file", body: "--vfr-holds stores still stretches as long frames. The default is a constant rate." },
];

const Note: React.FC<{ title: string; body: string; delay: number }> = ({ title, body, delay }) => (
  <div style={{ flex: 1, ...rise(useProgress(delay, delay + 20)) }}>
    <div style={{ fontSize: 40, fontWeight: 600, lineHeight: 1.2 }}>{title}</div>
    <div style={{ fontSize: 30, lineHeight: 1.45, marginTop: 16, color: COLOR.paperText }}>
      {body}
    </div>
  </div>
);

const toX = (frame: number) => LEFT + (frame / FRAMES_PER_CELL) * PITCH;

export const Holds: React.FC = () => {
  const frame = Math.min(useCurrentFrame(), CHAPTER_FRAMES - 1);
  const holding = frame >= HOLD_START && frame < HOLD_END;
  // Parked during the hold, then catches up with the real time.
  const head =
    frame < HOLD_START
      ? frame
      : interpolate(
          frame,
          [HOLD_END - 1, CATCH_UP, CHAPTER_FRAMES - 1],
          [HOLD_START, CATCH_UP, CHAPTER_FRAMES - 1],
          clamp,
        );

  return (
    <AbsoluteFill style={{ backgroundColor: COLOR.paper, color: COLOR.ink }}>
      <Heading title="A still picture is painted once" color={COLOR.ink} />
      <div
        style={{
          position: "absolute",
          left: LEFT,
          top: 224,
          fontSize: 38,
          color: COLOR.paperText,
          ...rise(useProgress(18, 38)),
        }}
      >
        This strip is the ten seconds you are watching now.
      </div>

      <div style={{ opacity: useProgress(26, 44) }}>
        <div
          style={{
            position: "absolute",
            left: LEFT,
            top: 340,
            width: 1680,
            display: "flex",
            justifyContent: "space-between",
            fontSize: 36,
            fontWeight: 600,
          }}
        >
          <div>{`Frame ${Math.floor(head)} of ${CHAPTER_FRAMES}`}</div>
          <div style={{ color: holding ? COLOR.ink : COLOR.blood }}>
            {holding ? "Holding: nothing to repaint" : "Moving: painting each frame"}
          </div>
        </div>
        {CELLS.map((i) => {
          const start = i * FRAMES_PER_CELL;
          const held = start >= HOLD_START && start < HOLD_END;
          const played = start <= head;
          return (
            <div
              key={i}
              style={{
                position: "absolute",
                left: LEFT + i * PITCH,
                top: STRIP_TOP,
                width: CELL,
                height: STRIP_HEIGHT,
                borderRadius: 6,
                backgroundColor: held
                  ? played ? COLOR.ink : "#cfc6ba"
                  : played ? COLOR.blood : "#efc6c4",
              }}
            />
          );
        })}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: STRIP_TOP - 14,
            width: 8,
            height: STRIP_HEIGHT + 28,
            borderRadius: 4,
            backgroundColor: COLOR.ink,
            transform: `translateX(${toX(head) - 6}px)`,
          }}
        />
        {BEATS.map((beat) => (
          <div
            key={beat.from}
            style={{
              position: "absolute",
              left: toX(beat.from),
              top: STRIP_TOP + STRIP_HEIGHT + 26,
              fontSize: 30,
              fontWeight: 600,
              color: beat.color,
            }}
          >
            {beat.label}
          </div>
        ))}
      </div>

      <div
        style={{ position: "absolute", left: LEFT, top: 750, width: 1680, display: "flex", gap: 72 }}
      >
        {NOTES.map((note, i) => (
          <Note key={note.title} {...note} delay={60 + i * 22} />
        ))}
      </div>
    </AbsoluteFill>
  );
};
