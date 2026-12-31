import { loadFont } from "@remotion/fonts";
import { staticFile } from "remotion";

export const FONT_FAMILY = "Inter Baseline";

// Bundled static TTFs: no network, no dependence on OS fonts. loadFont() blocks
// rendering until each face is ready.
const FACES = [
  ["400", "Inter_400Regular.ttf"],
  ["600", "Inter_600SemiBold.ttf"],
  ["800", "Inter_800ExtraBold.ttf"],
] as const;

export const loadFonts = () =>
  Promise.all(
    FACES.map(([weight, file]) =>
      loadFont({
        family: FONT_FAMILY,
        url: staticFile(`fonts/${file}`),
        weight,
      }),
    ),
  );
