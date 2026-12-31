/** File labels and search excerpts may shorten text only between visible characters. */
export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
