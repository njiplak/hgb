import { Composition } from "remotion";
import { HelloMotion } from "./01-hello-motion/HelloMotion";
import {
  SlidesCaptions,
  slidesMetadata,
} from "./02-slides-captions/SlidesCaptions";
import { HgbLaunch } from "./03-hgb-launch/HgbLaunch";
import {
  MEDIA_OVERLAY_FRAMES,
  MediaOverlay,
} from "./04-media-overlay/MediaOverlay";
import { loadFonts } from "./fonts";

void loadFonts();

const VIDEO = { width: 1920, height: 1080, fps: 30 } as const;

export const Root: React.FC = () => (
  <>
    <Composition
      id="HelloMotion"
      component={HelloMotion}
      durationInFrames={150}
      {...VIDEO}
    />
    <Composition
      id="SlidesCaptions"
      component={SlidesCaptions}
      defaultProps={{ durationInSeconds: 10 }}
      calculateMetadata={slidesMetadata}
      {...VIDEO}
    />
    <Composition
      id="SlidesCaptionsLong"
      component={SlidesCaptions}
      defaultProps={{ durationInSeconds: 180 }}
      calculateMetadata={slidesMetadata}
      {...VIDEO}
    />
    <Composition
      id="HgbLaunch"
      component={HgbLaunch}
      durationInFrames={1800}
      {...VIDEO}
    />
    <Composition
      id="MediaOverlay"
      component={MediaOverlay}
      durationInFrames={MEDIA_OVERLAY_FRAMES}
      {...VIDEO}
    />
  </>
);
