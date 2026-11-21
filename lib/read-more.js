// A long message shows its first lines, with Read more to open the rest, so
// one long paste does not push the whole chat out of view. Whether a message
// is long is read from its text, so a long chat needs no layout pass to know.
export const READ_MORE_CHARS = 600;
export const READ_MORE_LINES = 12;

export function isLongMessage(text) {
  const s = typeof text === "string" ? text : "";
  if (s.length > READ_MORE_CHARS) return true;
  let lines = 1;
  for (let at = s.indexOf("\n"); at !== -1; at = s.indexOf("\n", at + 1)) {
    if (++lines > READ_MORE_LINES) return true;
  }
  return false;
}
