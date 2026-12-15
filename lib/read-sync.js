// What one person's devices tell each other about what they have read: for
// each chat, the time of the newest message read on any of them. A chat read
// on the phone is read on the desktop too, and the other way round.
//
// Only a device that proved on its own connection that it is one of the
// person's (a sibling) sends or takes these. A chat goes by its topic, as in
// every frame but the two that hand a key over, and the time is a message's,
// not a device's clock. The frame names no room at its top level, so a build
// from before drops it unread.
//
// PeerSky Mobile has the same in backend/peerchat/read-sync.mjs.

export const LINK_READ_TYPE = "link-read";
// Chats in one frame. Every chat a device keeps goes in a few.
export const MAX_READS_PER_FRAME = 100;
// Frames a minute from one device, on a budget of their own: a busy chat on
// screen sends one at most each READ_SEND_DELAY_MS, and they never take from
// the budget the person's rooms and requests need.
export const MAX_READ_FRAMES_PER_WINDOW = 30;
// A sender's clock can put a message a little ahead of ours, and one of the
// person's devices can be a little ahead of another. A time read up to goes
// no further ahead of a device's own clock than this.
export const READ_AHEAD_MS = 60_000;
// Reads gathered before they go, so a chat on screen with messages coming in
// sends one frame for many.
export const READ_SEND_DELAY_MS = 1000;

const TOPIC = /^[0-9a-f]{64}$/;

/** A time read up to as kept: a whole number of milliseconds, or 0. */
export function readTime(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * The newest time a chat has had a message or reaction: as it was noted, or
 * its preview's, which is held back to the clock, for a chat from before.
 */
export function newestIn(room) {
  return Math.max(readTime(room?.newestAt), readTime(room?.lastMessage?.timestamp));
}

/**
 * Whether something with this time was read already. A time read up to that
 * is still ahead of this device's clock says nothing yet: it came from a clock
 * running ahead, and what others send meanwhile is new.
 */
export function readAlready(ts, readUpTo, now = Date.now()) {
  const upTo = readTime(readUpTo);
  return upTo > 0 && upTo <= now && Number(ts) <= upTo;
}

/**
 * The later of a chat's time read up to and a message's time, never further
 * ahead of now than a sender's clock can be.
 */
export function laterRead(current, at, now = Date.now()) {
  const kept = readTime(current);
  const next = Math.min(readTime(at), now + READ_AHEAD_MS);
  return next > kept ? next : kept;
}

/** Frames for these [topic, time] pairs, MAX_READS_PER_FRAME chats to a frame. */
export function readFrames(reads) {
  const list = [];
  for (const pair of Array.isArray(reads) ? reads : []) {
    const [topic, at] = Array.isArray(pair) ? pair : [];
    if (typeof topic === "string" && TOPIC.test(topic) && readTime(at)) list.push([topic, at]);
  }
  const frames = [];
  for (let i = 0; i < list.length; i += MAX_READS_PER_FRAME) {
    frames.push({ type: LINK_READ_TYPE, reads: list.slice(i, i + MAX_READS_PER_FRAME) });
  }
  return frames;
}

/**
 * What a frame says, checked: each topic once, with its latest time, no more
 * chats than a frame holds, and no time further ahead than READ_AHEAD_MS.
 */
export function takeReadFrame(frame, now = Date.now()) {
  if (!frame || frame.type !== LINK_READ_TYPE || !Array.isArray(frame.reads)) return [];
  const latest = new Map();
  for (const pair of frame.reads.slice(0, MAX_READS_PER_FRAME)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [topic, at] = pair;
    if (typeof topic !== "string" || !readTime(at)) continue;
    const key = topic.toLowerCase();
    if (!TOPIC.test(key)) continue;
    const time = Math.min(at, now + READ_AHEAD_MS);
    if (time > (latest.get(key) || 0)) latest.set(key, time);
  }
  return [...latest];
}
