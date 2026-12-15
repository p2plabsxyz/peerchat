// Messaging someone on another of their devices. A direct chat's key goes to
// the two people in it and to their own devices, and to nobody else, so a
// device in your chat with someone, under their name with its label, is
// theirs. Messaging it opens that chat instead of sending the same person a
// second request.
//
// PeerSky Mobile keeps the same rule in backend/peerchat/person-chat.mjs.
import { personName } from "./mentions.js";

/**
 * chats: the direct chats to look in, as { dmWith, partnerName, members },
 * members the ids seen in each. Returns the one with peerId in it, from the
 * person peerName names, or null.
 */
export function chatWithPerson(chats, peerId, peerName) {
  const id = String(peerId || "").toLowerCase();
  const person = personName(peerName).toLowerCase();
  if (!id || !person) return null;
  return (Array.isArray(chats) ? chats : []).find((chat) =>
    String(chat?.dmWith || "").toLowerCase() !== id &&
    (chat.members || []).some((member) => String(member).toLowerCase() === id) &&
    personName(chat.partnerName).toLowerCase() === person) || null;
}

/**
 * Direct chats with one person that are shown as one. Two of a person's
 * devices that each messaged someone before either had the other's chat made
 * two chats with them, and so did a request sent to the other device of
 * someone already in a chat. Each held part of the conversation.
 *
 * chats: [{ roomKey, accepted, asked, active, ids }], ids naming who each is
 * with: the key it is bound to and the person they proved they are. Chats
 * that share any of those are one conversation. It shows in its lowest key
 * among the accepted chats the other person has not left, so every device of
 * both people picks the same one. With none, it shows in a request this
 * person sent them, as when asking again after they left, and with none of
 * those either, in one they left. A chat declined or blocked never takes the
 * others in.
 *
 * Returns a Map from each chat shown in another to the one it shows in.
 */
export function mergedDirectChats(chats) {
  const list = (Array.isArray(chats) ? chats : []).filter((chat) => chat?.roomKey);
  const parent = list.map((_, index) => index);
  const find = (index) => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const owner = new Map();
  list.forEach((chat, index) => {
    for (const id of Array.isArray(chat.ids) ? chat.ids : []) {
      if (!id) continue;
      if (owner.has(id)) parent[find(index)] = find(owner.get(id));
      else owner.set(id, index);
    }
  });
  const groups = new Map();
  list.forEach((chat, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(chat);
  });
  const merged = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const accepted = group.filter((chat) => chat.accepted);
    const open = accepted.filter((chat) => chat.active);
    const asked = group.filter((chat) => chat.asked && !chat.accepted);
    const shown = (open.length ? open : asked.length ? asked : accepted).map((chat) => chat.roomKey).sort()[0];
    if (!shown) continue;
    for (const chat of group) if (chat.roomKey !== shown) merged.set(chat.roomKey, shown);
  }
  return merged;
}
