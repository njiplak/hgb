// Media, drawings and custom fonts for csrc/test_qjs_bridge.c, which passes `clip` (an MP4 of 2 s
// with sound, 320x240), `silent` (the same without sound) and `tone` (a WAV of 0.5 s) as props.
import { loadFont } from "@remotion/fonts";
import { AbsoluteFill, Audio, Composition, Img, OffthreadVideo, registerRoot, Sequence, staticFile, Video } from "remotion";
import pic from "./public/pic.png";

loadFont({ family: "Inter Baseline", url: staticFile("fonts/Inter_400Regular.ttf"), weight: "400" });
loadFont({ family: "My Font", url: staticFile("fonts/My-Regular.ttf") });
loadFont({ family: "My Font", url: staticFile("fonts/My-Italic.ttf"), weight: "bold", style: "italic" });
loadFont({ family: "Other", url: staticFile("fonts/Other[wght].ttf"), weight: "400 600" });

const SIZE = { width: 640, height: 360, fps: 30 } as const;
type Files = { clip: string; silent: string; tone: string };

const Pictures = () => (
  <AbsoluteFill>
    <Img src={staticFile("pic.png")} style={{ width: 100, objectFit: "cover", borderRadius: 8, opacity: 0.5 }} />
    <img src={pic} width={10} height="20" style={{ height: 30 }} />
    <Img src={staticFile("missing.png")} style={{ width: 5, height: 5, objectFit: "none" }} />
    before
    <span style={{ fontFamily: "'my font', sans-serif", fontWeight: 700 }}>
      custom <span style={{ fontStyle: "italic" }}>slanted</span>
    </span>
    <span style={{ fontFamily: "Unknown, Other", fontStyle: "italic" }}>second</span>
    <span style={{ fontFamily: "Inter Baseline" }}>built in</span>
  </AbsoluteFill>
);

const Players = ({ clip, silent, tone }: Files) => (
  <AbsoluteFill>
    <Sequence from={10} durationInFrames={30}>
      <OffthreadVideo src={clip} startFrom={15} volume={0.5} style={{ width: 160, objectFit: "cover" }} />
      <Sequence from={-5} layout="none">
        <Video src={silent} endAt={20} style={{ width: 16, height: 9 }} />
      </Sequence>
    </Sequence>
    <Sequence from={20}>
      <Audio src={tone} startFrom={6} endAt={18} volume={(f) => (f < 4 ? 0.25 : 1)} />
    </Sequence>
    <Video src={clip} muted playbackRate={2} style={{ width: 1, height: 1 }} />
  </AbsoluteFill>
);

const Loops = ({ clip, tone }: Files) => (
  <AbsoluteFill>
    <Audio src={tone} loop />
    <Sequence from={6} durationInFrames={12}>
      <OffthreadVideo src={clip} loop startFrom={3} endAt={8} style={{ width: 1, height: 1 }} />
    </Sequence>
    <Sequence from={30}>
      <Audio src={tone} playbackRate={0.5} />
    </Sequence>
    <Sequence from={10} freeze={2}>
      <Audio src={tone} />
    </Sequence>
  </AbsoluteFill>
);

const Drawing = () => (
  <AbsoluteFill>
    <svg width={48} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} style={{ color: "#112233" }}>
      <title>icon</title>
      <path d="M2 2h20v20H2z M6 6v12h12V6z" fill="#ff0000" stroke="none" fillRule="nonzero" />
      <circle cx="12" cy="12" r="3" />
      <g transform="translate(10 20) scale(2)" opacity={0.5}>
        <rect x={1} y={2} width={3} height={4} fill="blue" stroke="none" />
        <line x1={0} y1={0} x2={1} y2={1} strokeLinecap="round" strokeDasharray="1 2 3" />
      </g>
      <g opacity={0.5}>
        <title>nothing to see</title>
      </g>
    </svg>
    <svg width={100} height={50} style={{ overflow: "visible" }}>
      <rect width="100%" height="50%" rx={5} opacity={0.5} />
      <ellipse cx={50} cy={25} rx={10} ry={5} transform="rotate(90 50 25)" />
      <polygon points="0,0 10,0 10,10" stroke="lime" opacity={0.5} />
      <polyline points="0 0 10 0 10 10" fill="none" stroke="lime" strokeDasharray={20} strokeDashoffset={5} />
      <path d="M0 0a5 5 0 0110 0q5,5 10 0t10 0c1 1 2 2 3 0s2-2 3 0" fill="none" stroke="lime" transform="scale(1 2)" />
    </svg>
  </AbsoluteFill>
);

const CASES: Record<string, () => any> = {
  remote: () => <Img src="https://example.com/a.png" />,
  missing: () => <Img src="/nowhere/a.png" />,
  text: () => <svg viewBox="0 0 1 1"><text>no</text></svg>,
  gradient: () => <svg viewBox="0 0 1 1"><defs><linearGradient id="g" /></defs><rect width={1} height={1} fill="url(#g)" /></svg>,
  path: () => <svg viewBox="0 0 1 1"><path d="M0 0L1" /></svg>,
  font: () => {
    loadFont({ family: "Late", url: staticFile("fonts/Late.ttf") });
    return null;
  },
};

registerRoot(() => (
  <>
    <Composition id="Pictures" component={Pictures} durationInFrames={1} {...SIZE} />
    <Composition id="Players" component={Players} durationInFrames={90} {...SIZE} />
    <Composition id="Loops" component={Loops} durationInFrames={40} {...SIZE} />
    <Composition id="Drawing" component={Drawing} durationInFrames={1} {...SIZE} />
    <Composition id="Case" component={({ kind }: { kind: string }) => CASES[kind]()} durationInFrames={1} {...SIZE} />
  </>
));
