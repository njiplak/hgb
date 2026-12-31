import {Node, Rect, blur, makeScene2D} from '@motion-canvas/2d';

import {Scene3D, floor} from '../lib/mesh3d';
import {C, SERIF, Fill, Void, clamp01, flash, glitch, marks, mix, mono, outExpo, play, shake, slam, span, text} from '../lib/ui';
import {ACT, REVEAL} from '../timeline';

const LENGTH = ACT.hemoglobin - ACT.reveal;

interface Palette { bg: string; ink: string; accent: string }
const PAPER: Palette = {bg: C.white, ink: C.ink, accent: C.orange};
const INVERTED: Palette = {bg: C.crimson, ink: C.black, accent: C.white};

/** One line of the headline, rising into place. */
const rise = (value: string, t: number, at: number, x: number, y: number, fill: string) => {
  const k = outExpo(span(t, at, 0.5));
  return text(value, {x, y: y + 90 * (1 - k), size: 176, weight: 800, anchor: -1, fill, opacity: clamp01(k * 1.4)});
};

function paper(t: number, p: Palette) {
  const sweep = outExpo(span(t, REVEAL.underline, 0.5));
  // Drifts in slowly so that no frame stands still.
  return (
    <>
      <Fill color={p.bg} />
      <Node scale={1 + 0.018 * t}>
        {rise('Programmatic video', t, 0.0, -800, -90, p.ink)}
        {rise('rendered in', t, 0.4, -800, 110, p.ink)}
        {rise('Chrome', t, 0.65, 128, 110, p.accent)}
        <Rect x={136 + 310 * sweep} y={212} size={[620 * sweep, 14]} fill={p.accent} />
      </Node>
      {marks(p.ink, ACT.reveal, t, 'THE USUAL WAY')}
    </>
  );
}

function blood(t: number) {
  const since = Math.max(0, t - REVEAL.hit);
  const scene = new Scene3D({fov: 58, zOffset: 1.2, y: -40});
  floor(scene, since + 4, {height: 1.25, speed: 2.6, alpha: mix(1.25, 0.85, clamp01(since))});
  const logo = slam(t, REVEAL.hit - 0.4, 1, 0.1);
  const zoom = mix(1.32, 1, outExpo(span(t, REVEAL.hit, 0.6))) + 0.02 * since;
  const line = slam(t, REVEAL.tagline, 1.25);
  const pulse = 55 + 20 * Math.sin(since * 6.28);
  const [dx, dy] = shake(t, REVEAL.hit, 34);
  const [ex, ey] = shake(t, REVEAL.tagline, 12);
  return (
    <>
      <Void y={-30} radius={980} strength={0.55} />
      <Node x={dx + ex} y={dy + ey}>
        {scene.nodes()}
        <Rect y={-40} size={[1920, 3]} fill={'rgba(255,60,80,0.35)'} />
        <Node y={215} scale={[1, -0.65]} filters={[blur(7)]} opacity={mix(0.34, 0.16, span(t, REVEAL.tagline, 0.2))}>
          {text('hgb', {size: 470, weight: 700, font: SERIF, fill: C.blood, scale: zoom})}
        </Node>
        <Node scale={zoom} opacity={logo.opacity} y={-135}>
          {text('hgb', {size: 470, weight: 700, font: SERIF, fill: C.blood, glow: pulse})}
        </Node>
        <Node y={330} scale={line.scale} opacity={line.opacity}>
          {text('RENDERED IN BLOOD', {size: 84, weight: 700, font: SERIF, spacing: 14, fill: C.bone, glow: 26})}
        </Node>
        {mono('Remotion and Motion Canvas to MP4. No browser.', {y: 420, size: 28, fill: '#e2a6aa', plate: true, opacity: span(t, REVEAL.tagline + 0.25, 0.25)})}
      </Node>
      {marks(C.blood, ACT.reveal, t, 'hgb 0.1.0')}
    </>
  );
}


export default makeScene2D(function* (view) {
  yield* play(view, LENGTH, t => {
    if (t < REVEAL.glitch) return paper(t, PAPER);
    if (t < REVEAL.hit - 1e-6) {
      return glitch(t, REVEAL.glitch, REVEAL.hit, () => paper(t, PAPER), () => blood(REVEAL.hit), () => paper(t, INVERTED));
    }
    return <>{blood(t)}{flash(t, REVEAL.hit)}</>;
  });
});
