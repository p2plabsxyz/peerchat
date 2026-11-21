// What a draft replies to, kept by room the way the draft is, so going to
// another chat and back keeps the reply along with the words. The page's
// storage holds only the id of the message replied to, never its words: the
// quote is made again from the chat when it opens.
export const MAX_REPLY_DRAFTS = 50;
const ROOM_KEY = /^[a-f0-9]{64}$/;
// The longest id a reply carries (p2p.js clamps it to 64).
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Room key to message id, from what the page stored. Anything else is left out.
export function readReplyDrafts(serialized) {
  let stored = null;
  try {
    stored = typeof serialized === "string" && serialized.length <= 64 * 1024 ? JSON.parse(serialized) : null;
  } catch {
    return {};
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const drafts = {};
  for (const [roomKey, id] of Object.entries(stored)) {
    if (Object.keys(drafts).length >= MAX_REPLY_DRAFTS) break;
    if (ROOM_KEY.test(roomKey) && typeof id === "string" && MESSAGE_ID.test(id)) drafts[roomKey] = id;
  }
  return drafts;
}

// The replies with this room's set to id, newest first. No id clears it.
export function setReplyDraft(drafts, roomKey, id) {
  const rest = Object.entries(drafts || {}).filter(([key]) => key !== roomKey);
  const keep = ROOM_KEY.test(String(roomKey)) && typeof id === "string" && MESSAGE_ID.test(id);
  return Object.fromEntries((keep ? [[roomKey, id], ...rest] : rest).slice(0, MAX_REPLY_DRAFTS));
}
