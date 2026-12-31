// @remotion/fonts: records which file holds which face. The host program reads the files
// (qjs_list_fonts), so there is nothing to wait for.
import { type LoadFontOptions, registerFont } from "./fonts";

export function loadFont(options: LoadFontOptions): Promise<void> {
  registerFont(options);
  return Promise.resolve();
}
