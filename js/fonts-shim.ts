// @remotion/fonts: the native rasterizer owns the font files, so loading is a no-op.
export const loadFont = (_options: { family: string; url: string; weight?: string }): Promise<void> =>
  Promise.resolve();
