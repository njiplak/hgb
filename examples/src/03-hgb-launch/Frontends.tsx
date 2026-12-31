import { AbsoluteFill, Easing, interpolate, useCurrentFrame } from "remotion";
import { clamp, COLOR, Heading, rise, useProgress } from "./theme";

type CardProps = {
  title: string;
  format?: string;
  body: string;
  accent: string;
  left: number;
  top: number;
  width: number;
  delay: number;
};

const CARD_HEIGHT = 284;

const Card: React.FC<CardProps> = ({ title, format, body, accent, left, top, width, delay }) => (
  <div
    style={{
      position: "absolute",
      left,
      top,
      width,
      height: CARD_HEIGHT,
      boxSizing: "border-box",
      padding: 44,
      borderRadius: 28,
      border: `2px solid ${COLOR.nightLine}`,
      backgroundColor: COLOR.nightCard,
      ...rise(useProgress(delay, delay + 20), 50),
    }}
  >
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
      <div style={{ fontSize: 44, fontWeight: 800, lineHeight: 1.2 }}>{title}</div>
      {format ? (
        <div style={{ fontSize: 34, fontWeight: 600, color: accent }}>{format}</div>
      ) : null}
    </div>
    <div
      style={{
        height: 8,
        borderRadius: 4,
        marginTop: 22,
        width: `${useProgress(delay + 12, delay + 48, Easing.inOut(Easing.cubic)) * 100}%`,
        backgroundColor: accent,
      }}
    />
    <div style={{ fontSize: 30, lineHeight: 1.4, marginTop: 24, color: COLOR.nightText }}>
      {body}
    </div>
  </div>
);

type WireProps = { x: number; y: number; length: number; color: string; from: number; to: number };

const Wire: React.FC<WireProps> = ({ x, y, length, color, from, to }) => (
  <div
    style={{
      position: "absolute",
      left: x,
      top: y - 3,
      height: 6,
      width: length * useProgress(from, to, Easing.linear),
      backgroundColor: color,
    }}
  />
);

const TOP_Y = 440;
const BOTTOM_Y = 790;
const MID_Y = (TOP_Y + BOTTOM_Y) / 2;
const JOIN_X = 830;

/** A frame's worth of data on its way to the MP4 file. */
const Packet: React.FC<{ start: number; y: number; color: string }> = ({ start, y, color }) => {
  const frame = useCurrentFrame() - start;
  if (frame < 0 || frame > 44) return null;
  return (
    <div
      style={{
        position: "absolute",
        left: interpolate(frame, [0, 14, 30, 44], [730, JOIN_X - 11, JOIN_X - 11, 908], clamp),
        top: interpolate(frame, [14, 30], [y - 11, MID_Y - 11], clamp),
        width: 22,
        height: 22,
        borderRadius: 11,
        backgroundColor: color,
      }}
    />
  );
};

export const Frontends: React.FC = () => {
  const drop = useProgress(100, 112, Easing.linear) * (MID_Y - TOP_Y);
  return (
    <AbsoluteFill style={{ backgroundColor: COLOR.night, color: COLOR.white }}>
      <Heading title="Two frontends, one binary" color={COLOR.white} />

      <Wire x={740} y={TOP_Y} length={JOIN_X - 740} color={COLOR.amber} from={90} to={100} />
      <Wire x={740} y={BOTTOM_Y} length={JOIN_X - 740} color={COLOR.sky} from={90} to={100} />
      <div
        style={{
          position: "absolute",
          left: JOIN_X - 3,
          top: TOP_Y - 3,
          width: 6,
          height: drop,
          backgroundColor: COLOR.amber,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: JOIN_X - 3,
          top: BOTTOM_Y + 3 - drop,
          width: 6,
          height: drop,
          backgroundColor: COLOR.sky,
        }}
      />
      <Wire x={JOIN_X - 3} y={MID_Y} length={83} color={COLOR.blood} from={112} to={120} />
      <Wire x={1330} y={MID_Y} length={80} color={COLOR.blood} from={146} to={156} />
      {[166, 190, 214].map((start) => (
        <Packet key={start} start={start} y={TOP_Y} color={COLOR.amber} />
      ))}
      {[178, 202, 226].map((start) => (
        <Packet key={start} start={start} y={BOTTOM_Y} color={COLOR.sky} />
      ))}

      <Card
        title="Remotion"
        format="SIR1"
        body="A styled node tree. Blood lays out the flexbox, CSS boxes and text."
        accent={COLOR.amber}
        left={120}
        top={TOP_Y - CARD_HEIGHT / 2}
        width={620}
        delay={28}
      />
      <Card
        title="Motion Canvas"
        format="DLR1"
        body="A vector draw list: shapes, paths and text in canvas pixels."
        accent={COLOR.sky}
        left={120}
        top={BOTTOM_Y - CARD_HEIGHT / 2}
        width={620}
        delay={42}
      />
      <Card
        title="Rasterizer"
        body="SIMD code in Blood, multithreaded."
        accent={COLOR.blood}
        left={910}
        top={MID_Y - CARD_HEIGHT / 2}
        width={420}
        delay={106}
      />
      <Card
        title="MP4 muxer"
        body="Hardware H.264, with AAC audio."
        accent={COLOR.blood}
        left={1410}
        top={MID_Y - CARD_HEIGHT / 2}
        width={390}
        delay={140}
      />
    </AbsoluteFill>
  );
};
