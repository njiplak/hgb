export type Slide = {
  kicker: string;
  title: string;
  caption: string;
} & (
  | { kind: "text"; body: string }
  | { kind: "columns"; columns: { heading: string; body: string }[] }
  | { kind: "tags"; body: string; tags: string[] }
);

export const SLIDES: Slide[] = [
  {
    kind: "text",
    kicker: "Layout",
    title: "Long text has to wrap the same way every time",
    body: "This paragraph is wide enough to break across several lines. Line breaks depend on glyph advances, kerning and the width of the container, so a single wrong measurement moves every word that follows it.",
    caption: "Words appear one at a time and then hold still",
  },
  {
    kind: "columns",
    kicker: "Flexbox",
    title: "Three columns share the row",
    columns: [
      {
        heading: "Grow",
        body: "Each column takes an equal part of the free space.",
      },
      {
        heading: "Stretch",
        body: "Cards match the height of the tallest one, even when their own text is much shorter than the text beside them.",
      },
      { heading: "Gap", body: "Spacing comes from the container." },
    ],
    caption: "Equal widths, equal heights, different amounts of text",
  },
  {
    kind: "tags",
    kicker: "Repetition",
    title: "Most frames in a slideshow never change",
    body: "Once the entrance and the caption are finished, the picture stays identical until the next slide.",
    tags: [
      "wrapped tags",
      "rounded corners",
      "static holds",
      "word captions",
      "progress bar",
      "bundled fonts",
    ],
    caption: "A renderer can skip work when nothing has moved",
  },
];
