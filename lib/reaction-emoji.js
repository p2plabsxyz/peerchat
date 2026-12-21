// A reaction is one RGI emoji grapheme of at most 32 UTF-16 units, as on the
// phone. Anything else is dropped, sent or received.
export const MAX_REACTION_LENGTH = 32;

const RGI_EMOJI = /^\p{RGI_Emoji}$/v;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function isReactionEmoji(value) {
  if (typeof value !== "string" || !value || value.length > MAX_REACTION_LENGTH) return false;
  if (!RGI_EMOJI.test(value)) return false;
  const parts = graphemes.segment(value)[Symbol.iterator]();
  parts.next();
  return parts.next().done === true;
}

// What a reaction may carry: one emoji, or nothing, which takes it back.
export function isReactionValue(value) {
  return value === "" || isReactionEmoji(value);
}
