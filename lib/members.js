/**
 * One row per person, not one per key.
 *
 * A peer id comes from a device key, so somebody who reinstalls, or who joins
 * from a laptop as well as a phone, arrives as a new member under the same
 * name. The room remembers every one of them, and the list then shows the same
 * person twice or three times over with the same picture.
 *
 * Shared with mobile (backend/peerchat/members.mjs) so the member list, the
 * count and the people search all agree on what counts as one person.
 */
export function collapseMembers(members) {
  const byName = new Map();

  for (const member of members) {
    const name = memberKey(member);
    if (!name) continue;
    const existing = byName.get(name);
    if (!existing || prefers(member, existing)) byName.set(name, member);
  }

  return [...byName.values()];
}

/** What makes a row one person: their name, as collapseMembers reads it. */
export function memberKey(member) {
  return String(member?.username || member?.id || "").toLowerCase();
}

/**
 * The order Room info lists people in while it is open.
 *
 * The list comes sorted: here, then away, then gone. It is drawn again each
 * time someone goes idle, comes back or reconnects, and taking that order
 * each time moved people up and down while you read it. In a busy room that
 * never stopped, and the list looked like it was flickering. The order is
 * taken once, as Room info opens: a dot changes where it is, someone new goes
 * at the end, and someone gone is gone. The phone does the same
 * (app/peerchat/member-order.mjs).
 *
 * @param {string[] | null} heldKeys the order to keep, or null to take the
 * list's own
 * @param {Array<{ id?: string, username?: string }>} members sorted, one per
 * person
 * @returns {{ members: any[], keys: string[] }} the list to show and the order
 * to keep for next time
 */
export function holdMemberOrder(heldKeys, members) {
  const list = Array.isArray(members) ? members : [];
  if (!Array.isArray(heldKeys)) return { members: list, keys: list.map(memberKey) };

  const place = new Map(heldKeys.map((key, index) => [key, index]));
  const kept = [];
  const added = [];
  for (const member of list) {
    if (place.has(memberKey(member))) kept.push(member);
    else added.push(member);
  }
  kept.sort((left, right) => place.get(memberKey(left)) - place.get(memberKey(right)));
  const shown = [...kept, ...added];
  return { members: shown, keys: shown.map(memberKey) };
}

// You are always yourself. Failing that, the copy that is here now is the one
// worth showing, because it is the one that can be messaged.
function prefers(candidate, existing) {
  if (candidate.self !== existing.self) return candidate.self === true;
  if (candidate.online !== existing.online) return candidate.online === true;
  // Away on one device and here on another is here.
  if (candidate.online && !candidate.idle !== !existing.idle) return !candidate.idle;
  return false;
}

/**
 * The people you can search for, from the welcome room's own member list.
 *
 * Same rules as the member list, because it is the same list: removed people
 * are gone, you are not in your own results, and one row per person. Online
 * first, so whoever can actually be reached is at the top.
 */
export function buildDirectory({
  members = {},
  peerProfiles = {},
  onlinePeers = new Set(),
  idlePeers = new Set(),
  bans = [],
  selfId = "",
  query = "",
} = {}) {
  const removed = new Set((bans || []).map((ban) => ban?.id));
  const q = String(query || "").trim().toLowerCase();

  const people = Object.entries(members || {})
    .filter(([id]) => id !== selfId && !removed.has(id))
    .map(([id, member]) => ({
      id,
      username: peerProfiles[id]?.username || member?.username || id,
      avatar: peerProfiles[id]?.avatar || member?.avatar || null,
      online: onlinePeers.has(id),
      idle: onlinePeers.has(id) && idlePeers.has(id),
      self: false,
    }));

  // Collapsed before the search runs, so the row you see for a name is the same
  // one whether you typed anything or not.
  return collapseMembers(people)
    // Someone who never took a name never took part.
    .filter((person) => person.username !== person.id)
    .filter((person) => !q || person.username.toLowerCase().includes(q))
    .sort((a, b) => (a.online === b.online ? 0 : a.online ? -1 : 1));
}
