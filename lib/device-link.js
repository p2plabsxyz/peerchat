// One person on several devices. Each device keeps its own network key, so
// each is its own member in a room, told apart by a fixed label after the
// name: "ada" on the device the name was made on, then "ada@mobile",
// "ada@desktop1". The label never changes and cannot be edited.
//
// A link is a secret the person's devices share. It travels only inside the
// sealed, code-checked transfers between them. A profile carries a proof made
// with it and the network key of the device sending it, so one of the person's
// devices takes a new name, and the rooms it is in, from another, and nobody
// else can: a proof forwarded by someone else fails on their connection.
//
// PeerSky Mobile keeps the same rules in backend/peerchat/device-link.mjs.
import { createHash, createHmac, randomBytes } from "crypto";
import { normalizeKeyChain } from "./key-chain.js";

const KEY_RE = /^[0-9a-f]{64}$/;
const LABEL_RE = /^(mobile|desktop[0-9]{0,3})$/;
const ROOM_KEY_RE = /^[0-9a-f]{64}$/;
const PEER_ID_RE = /^[0-9a-f]{8}$/;
const USERNAME_RE = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;
const MAX_LABELS = 32;
const MAX_TRANSFER_ROOMS = 500;
const MAX_NAME = 50;
const MAX_ROOM_NAME = 80;
const MAX_BIO = 300;
const MAX_LINK = 512;
export const TRANSFER_VERSION = 1;

function clamp(value, max) {
  return (typeof value === "string" ? value : "").slice(0, max);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function normalizeLabel(value) {
  const label = typeof value === "string" ? value.trim().toLowerCase() : "";
  return LABEL_RE.test(label) ? label : "";
}

export function normalizeUsername(value) {
  if (typeof value !== "string") return "";
  const name = value.trim().replace(/\s+/g, " ");
  return name.length <= MAX_NAME && USERNAME_RE.test(name) ? name : "";
}

// What everyone sees. The device the name was made on has no label. Names are
// kept to 50 characters everywhere, so a long one gives way to the label.
export function displayName(username, label) {
  const name = typeof username === "string" ? username : "";
  const suffix = normalizeLabel(label);
  if (!name || !suffix) return name;
  return `${name.slice(0, MAX_NAME - suffix.length - 1).trimEnd()}@${suffix}`;
}

export function createLink(origin) {
  return { key: randomBytes(32).toString("hex"), origin: origin === "mobile" ? "mobile" : "desktop", labels: [] };
}

export function mergeLabels(...lists) {
  const labels = new Set();
  for (const list of lists) {
    for (const value of Array.isArray(list) ? list : []) {
      const label = normalizeLabel(value);
      if (label) labels.add(label);
    }
  }
  return [...labels].sort().slice(0, MAX_LABELS);
}

export function normalizeLink(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key = typeof raw.key === "string" ? raw.key.toLowerCase() : "";
  if (!KEY_RE.test(key)) return null;
  return { key, origin: raw.origin === "mobile" ? "mobile" : "desktop", labels: mergeLabels(raw.labels) };
}

// Public: two members with the same link id are one person.
export function linkId(link) {
  return link?.key ? sha256(`peerchat-device-link\n${link.key}`).slice(0, 32) : "";
}

// Where the person's devices meet when they share no room: a topic only the
// link's holders can work out, the link id included, since that one is sent
// with every profile. A room was the only place they met before, so two
// devices linked when neither was in a room never met at all, and a room made
// on one later never reached the other.
const DEVICES_TOPIC_CONTEXT = "peersky-chat:devices:";
const DEVICES_PROOF_CONTEXT = "peersky-chat:devices-proof:";
const DEVICES_PROOF_LABEL = "peersky-chat/2 devices";
const HEX_RE = /^(?:[0-9a-f]{2})+$/;

export function devicesTopic(link) {
  if (!link?.key || !KEY_RE.test(link.key)) return null;
  return createHash("sha256").update(DEVICES_TOPIC_CONTEXT + link.key).digest();
}

function toHex(value) {
  if (typeof value === "string") return value.toLowerCase();
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex");
  }
  return "";
}

// Sent on every connection, like a room's proof (lib/room-proof.js): made
// with the link, over this connection's handshake and the sender's network
// key, so it shows the other side one of the person's devices is here and
// tells anyone else nothing. Good on this connection alone.
export function devicesProof(link, handshakeHash, senderKey) {
  if (!link?.key || !KEY_RE.test(link.key)) return "";
  const handshake = toHex(handshakeHash);
  const sender = toHex(senderKey);
  if (!HEX_RE.test(handshake) || !KEY_RE.test(sender)) return "";
  const key = createHash("sha256").update(DEVICES_PROOF_CONTEXT + link.key).digest();
  return createHmac("sha256", key).update(`${DEVICES_PROOF_LABEL}\n${handshake}\n${sender}`).digest("hex");
}

export function checkDevicesProof(link, handshakeHash, senderKey, proof) {
  if (typeof proof !== "string" || !KEY_RE.test(proof)) return false;
  return sameHex(proof, devicesProof(link, handshakeHash, senderKey));
}

// A direct chat this person holds, shown to their own devices by the other
// person. Each of the person's devices sends its ticket for a chat to the
// other person's devices, and they hand it back to a device of this person
// that was away when the chat began: that device checks it with the link and
// joins the chat with its history, with no second request. Only the link's
// holders can make one, and it names one chat. PeerSky Mobile makes the same
// bytes (dmTicket in backend/peerchat/device-link.mjs), and both pin one
// vector.
const DM_TICKET_CONTEXT = "peersky-chat:dm-ticket:";
const DM_TICKET_LABEL = "peersky-chat/2 dm ticket";

export function dmTicket(link, roomKey) {
  const room = typeof roomKey === "string" ? roomKey.toLowerCase() : "";
  if (!link?.key || !KEY_RE.test(link.key) || !ROOM_KEY_RE.test(room)) return "";
  const key = createHash("sha256").update(DM_TICKET_CONTEXT + link.key).digest();
  return createHmac("sha256", key).update(`${DM_TICKET_LABEL}\n${room}`).digest("hex");
}

export function checkDmTicket(link, roomKey, ticket) {
  if (typeof ticket !== "string" || !KEY_RE.test(ticket)) return false;
  const expected = dmTicket(link, roomKey);
  return !!expected && sameHex(ticket, expected);
}

// A desktop's number. "desktop" and "desktop1" are both the first: an earlier
// PeerChat named the first desktop either way. 0 for any other label.
export function desktopNumber(label) {
  const value = normalizeLabel(label);
  if (!value.startsWith("desktop")) return 0;
  return value === "desktop" ? 1 : Number(value.slice("desktop".length));
}

// The label a new device gets. There is one phone. A desktop gets the lowest
// number no other device of the person's was seen with, the first one plain
// "desktop". Only labels seen on devices count: an earlier PeerChat kept a
// number for every transfer it made, used or not, and a third device came out
// as desktop5.
export function nextLabel(seenLabels, targetType) {
  if (targetType === "mobile") return "mobile";
  const taken = new Set(mergeLabels(seenLabels).map(desktopNumber));
  let number = 1;
  while (taken.has(number)) number += 1;
  return number === 1 ? "desktop" : `desktop${number}`;
}

// Whether a desktop sent a transfer again takes the label in it: only a lower
// number than its own, the way one numbered by an earlier PeerChat moves down.
export function takesLowerLabel(current, offered) {
  const from = desktopNumber(current);
  const to = desktopNumber(offered);
  return from > 0 && to > 0 && to < from;
}

// The network key the connection was made with: 32 bytes, as hex.
export function normalizeDeviceKey(value) {
  const key = typeof value === "string" ? value.toLowerCase() : "";
  return KEY_RE.test(key) ? key : "";
}

function proofFields(id, name, bio, avatar, at, labels, device) {
  return JSON.stringify([id, name, bio, avatar ? sha256(avatar) : "", at, labels, device]);
}

function mac(key, fields) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(fields).digest("hex");
}

function sameHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Sent with every profile. Covers the name without its label, the bio, the
// picture and when they were set, so a sibling can take all four, and the
// network key of the device sending it, so nobody can pass it on as theirs.
export function makeProfileProof(link, profile, deviceKey) {
  if (!link?.key) return null;
  const device = normalizeDeviceKey(deviceKey);
  if (!device) return null;
  const id = linkId(link);
  const name = normalizeUsername(profile?.username);
  if (!name) return null;
  const bio = clamp(profile?.bio, MAX_BIO);
  const at = Number.isSafeInteger(profile?.at) && profile.at > 0 ? profile.at : 0;
  const labels = mergeLabels(link.labels);
  return { id, name, bio, at, labels, mac: mac(link.key, proofFields(id, name, bio, profile?.avatar || null, at, labels, device)) };
}

// True only for a proof made with this link, for this picture, by the device
// whose network key the connection was made with.
export function checkProfileProof(link, proof, avatar, deviceKey) {
  if (!link?.key || !proof || typeof proof !== "object") return false;
  const device = normalizeDeviceKey(deviceKey);
  if (!device) return false;
  const id = linkId(link);
  if (proof.id !== id) return false;
  const name = normalizeUsername(proof.name);
  if (!name || name !== proof.name) return false;
  if (typeof proof.bio !== "string" || proof.bio.length > MAX_BIO) return false;
  if (!Number.isSafeInteger(proof.at) || proof.at < 0) return false;
  const labels = mergeLabels(proof.labels);
  if (!Array.isArray(proof.labels) || labels.length !== proof.labels.length) return false;
  return sameHex(proof.mac, mac(link.key, proofFields(id, name, proof.bio, avatar || null, proof.at, labels, device)));
}

function normalizeTransferRoom(raw) {
  if (!raw || typeof raw !== "object") return null;
  const roomKey = typeof raw.roomKey === "string" ? raw.roomKey.toLowerCase() : "";
  if (!ROOM_KEY_RE.test(roomKey)) return null;
  const isDM = raw.isDM === true;
  const dmWith = typeof raw.dmWith === "string" ? raw.dmWith.toLowerCase() : "";
  if (isDM && !PEER_ID_RE.test(dmWith)) return null;
  const creatorKey = typeof raw.creatorKey === "string" ? raw.creatorKey.toLowerCase() : "";
  const creatorProof = typeof raw.creatorProof === "string" ? raw.creatorProof.toLowerCase() : "";
  const createdBy = typeof raw.createdBy === "string" ? raw.createdBy.toLowerCase() : "";
  // A direct chat's other person as this person's device knows them: the key
  // it is bound to, the person their devices proved they are, and their
  // ticket for it (see dmTicket).
  const dmWithKey = isDM ? normalizeDeviceKey(raw.dmWithKey) : "";
  const dmPerson = isDM ? normalizeDeviceKey(raw.dmPerson) : "";
  const partnerTicket = isDM ? normalizeDeviceKey(raw.partnerTicket) : "";
  return {
    roomKey,
    name: clamp(raw.name, MAX_ROOM_NAME),
    bio: clamp(raw.bio, MAX_BIO),
    link: clamp(raw.link, MAX_LINK),
    isDM,
    dmWith: isDM ? dmWith : "",
    ...(dmWithKey && dmWithKey.startsWith(dmWith) && { dmWithKey }),
    ...(dmPerson && { dmPerson }),
    ...(partnerTicket && { partnerTicket }),
    createdAt: Number.isSafeInteger(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : 0,
    // When the person joined. The other device joins as of then, so the
    // room's history since then comes to it too.
    joinedAt: Number.isSafeInteger(raw.joinedAt) && raw.joinedAt > 0 ? raw.joinedAt : 0,
    createdBy: PEER_ID_RE.test(createdBy) ? createdBy : "",
    createdByName: clamp(raw.createdByName, MAX_NAME + 20),
    creatorKey: KEY_RE.test(creatorKey) ? creatorKey : "",
    // The secret that made the room's key out of the creator's, which the
    // receiving device checks before it keeps it. See room-move.js.
    ...(KEY_RE.test(creatorProof) && { creatorProof }),
    // A room whose keys rotate: from the earliest hour this device holds, so
    // the other device reads the same history. See key-chain.js.
    ...(normalizeKeyChain(raw.chain) && { chain: normalizeKeyChain(raw.chain) }),
  };
}

// What goes to another of the person's devices: the link, the label that
// device takes, the profile, and the rooms to join. Room keys are secret; the
// transfer carrying this is sealed to the other device.
export function makeTransfer({ link, label, profile, rooms }) {
  return normalizeTransfer({
    version: TRANSFER_VERSION,
    label,
    link,
    profile,
    rooms,
  });
}

// Rooms one of the person's devices offers another: the same entries a
// transfer carries, checked the same way.
export function normalizeSharedRooms(list) {
  const rooms = [];
  const seen = new Set();
  for (const room of Array.isArray(list) ? list : []) {
    const entry = normalizeTransferRoom(room);
    if (!entry || seen.has(entry.roomKey)) continue;
    seen.add(entry.roomKey);
    rooms.push(entry);
    if (rooms.length === MAX_TRANSFER_ROOMS) break;
  }
  return rooms;
}

export function normalizeTransfer(raw, { maxAvatar = 1_400_000 } = {}) {
  if (!raw || typeof raw !== "object" || raw.version !== TRANSFER_VERSION) return null;
  const link = normalizeLink(raw.link);
  const label = normalizeLabel(raw.label);
  if (!link || !label) return null;
  const username = normalizeUsername(raw.profile?.username);
  const avatar = typeof raw.profile?.avatar === "string" && raw.profile.avatar.length <= maxAvatar &&
    raw.profile.avatar.startsWith("data:image/")
    ? raw.profile.avatar
    : null;
  const at = Number.isSafeInteger(raw.profile?.at) && raw.profile.at > 0 ? raw.profile.at : 0;
  const rooms = normalizeSharedRooms(raw.rooms);
  return {
    version: TRANSFER_VERSION,
    label,
    link,
    profile: username ? { username, bio: clamp(raw.profile?.bio, MAX_BIO), avatar, at } : null,
    rooms,
  };
}
