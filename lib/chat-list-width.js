// How wide the chat list is on this computer. It starts as wide as it was
// before 1.1.1, and the bar between the chats and the conversation makes it
// wider or narrower: drag it, or focus it and use the arrow keys. The width
// is kept on this computer only, and a double click on the bar (or Enter on
// it) goes back to the width it starts with.

// The narrowest the chats can be and still show a name and a time.
export const MIN_WIDTH = 220;
// The widest. Never more than half the page either, so the conversation
// always keeps the other half.
export const MAX_WIDTH = 560;
// How far an arrow key moves the bar, and with Shift held.
export const STEP = 16;
export const BIG_STEP = 64;
export const STORAGE_KEY = "peerchat-chat-list-width";

// The width before the bar is ever moved: a third of the page, from 200px up
// to 360px. styles.css says the same: clamp(200px, 34vw, 360px).
export function defaultWidth(pageWidth) {
  const page = Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : 0;
  return Math.round(Math.min(360, Math.max(200, page * 0.34)));
}

export function maxWidth(pageWidth) {
  const page = Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : 0;
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(page / 2)));
}

// A width the bar can be at on a page this wide.
export function clampWidth(width, pageWidth) {
  if (!Number.isFinite(width)) return Math.max(MIN_WIDTH, Math.min(maxWidth(pageWidth), defaultWidth(pageWidth)));
  return Math.round(Math.min(maxWidth(pageWidth), Math.max(MIN_WIDTH, width)));
}

// The width kept from before, or null when there is none or it is not one
// the bar could have set.
export function readWidth(storage) {
  let raw;
  try {
    raw = storage?.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (typeof raw !== "string" || !/^\d{1,4}$/.test(raw)) return null;
  const width = Number(raw);
  return width >= MIN_WIDTH && width <= MAX_WIDTH ? width : null;
}

// Keeps a width, or forgets it with null.
export function saveWidth(storage, width) {
  try {
    if (width == null) storage?.removeItem(STORAGE_KEY);
    else storage?.setItem(STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Private storage can refuse; the width then lasts until the page closes.
  }
}

// The width a key on the bar asks for: a number, null for Enter (back to the
// width it starts with), or undefined for a key the bar leaves alone.
export function widthForKey(key, width, pageWidth, { shift = false } = {}) {
  const step = shift ? BIG_STEP : STEP;
  switch (key) {
    case "ArrowLeft": return clampWidth(width - step, pageWidth);
    case "ArrowRight": return clampWidth(width + step, pageWidth);
    case "Home": return clampWidth(MIN_WIDTH, pageWidth);
    case "End": return maxWidth(pageWidth);
    case "Enter": return null;
    default: return undefined;
  }
}
