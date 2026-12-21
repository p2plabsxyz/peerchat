import { PassThrough } from "stream";
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "crypto";
import { existsSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "fs";
import {
  checkContent as moderationCheckContent,
  initModeration,
  checkMessage as moderationCheck,
  isKicked as moderationIsKicked,
} from "./moderation.js";
import {
  peerSharesRoom,
  sharedRoomsFromTopics,
  soleKeyFor,
  topicHex,
} from "./routing.js";
import { attachChatTransport, holdChatTransport } from "./transport.js";
import {
  decodeMessagePayload,
  encodeMessagePayload,
  extractFirstHttpUrl,
  resolveLinkPreview,
  sanitizePreview,
} from "./lib/link-preview.js";
import b4a from "b4a";

export const CHAT_STORAGE = "peersky-chat-rooms.json";

const MAX_SENDER_LEN = 200;
const MAX_MSG_LEN = 64 * 1024;
const MAX_NAME_LEN = 80;
const MAX_BIO_LEN = 300;
const MAX_LINK_LEN = 512;
const MAX_AVATAR_B64 = 1_400_000;
const MAX_FILE_NAME_LEN = 200;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 60;
const KEEPALIVE_MS = 15_000;
// PeerSky Desktop learns that a tab's page is gone only when it next writes to
// it, so a page's stream gets a comment line, which the page never sees, this
// often. Without it a closed tab's chat would stay on screen until the next
// heartbeat.
const PAGE_PROBE_MS = 2_000;
const PING_MS = 25_000;
const SEEN_CAP = 10_000;
const PERSIST_DELAY_MS = 2_000;
// A write waits at least this many times as long as the last one took, so
// writing takes no more than a twentieth of the time, and never longer than
// PERSIST_MAX_DELAY_MS. A file with everyone met in a big room, and their
// pictures, took long enough that a busy room kept the main process writing.
const PERSIST_COST_SHARE = 20;
const PERSIST_MAX_DELAY_MS = 10_000;
const MAX_BLOCKED_PEERS = 500;
// Comfortably under the 256 KB a receiver will accept, on this side and on mobile.
const MEMBERS_LIST_MAX_BYTES = 192 * 1024;
// Each new connection is told about this many people in a room at most, the
// most recent first, as the phone does. A room has no limit on who joins; what
// is bounded is what one device copies and resends. Sending everybody, pictures
// included, on every connection grew with the room until a big one was hundreds
// of MB per connection.
const MAX_SHARED_MEMBERS = 100;
// Rooms have no member limit, but the list of names kept for one does. Someone
// else's list is only their word, and without this a peer could send made-up
// people until the disk was full. A peer shares at most MAX_SHARED_MEMBERS, so
// that is all one list may add.
const MAX_STORED_MEMBERS = 10000;
// And this much of a room's log goes to a peer when it connects, newest last,
// as on the phone. Every entry from the start used to be read and sent.
const MAX_SYNC_ENTRIES = 200;
const DM_CONTROL_TYPES = new Set(["dm-invite", "dm-accept", "dm-reject", "dm-blocked"]);
// Messages others pass on arrive on one connection from many people, so they
// have their own, bigger budget there, and each person's own limit applies to
// them whichever way they came. See passOn.
const MAX_PASSED_PER_WINDOW = 1200;
const MAX_AUTHOR_MESSAGES_PER_WINDOW = 120;
// Passing on is for what is being said now. Anything older comes in history,
// which starts at the right time for each person.
const MAX_PASSED_MESSAGE_AGE_MS = 10 * 60 * 1000;
// Ids first: a newer build hears only the id of each new message from most of
// its connections, and asks one of them for the message itself. See passOn.
const HAVE_BATCH_MS = 50;
const MAX_IDS_PER_FRAME = 256;
const MAX_HAVE_IDS_PER_WINDOW = 6000;
const MAX_WANT_IDS_PER_WINDOW = 6000;
// How long an asked-for message has to arrive before the next neighbour that
// has it is asked, and how long to keep trying at all.
const WANT_RETRY_MS = 3000;
const WANT_GIVE_UP_MS = 30_000;
const MAX_WANTED = 4096;
// Of those, how many one connection's ids and one room's may be. One member
// could fill the whole list with made-up ids, from P2P Republic say, and real
// ids from every other room were not asked for until they ran out.
const MAX_WANTED_PER_PEER = 512;
const MAX_WANTED_PER_ROOM = 2048;
const MAX_REMEMBERED_PASSES = 4096;
const MAX_IDS_HEARD_PER_PEER = 2048;
const MAX_AUTHOR_RATES = 4096;
const MAX_PROVEN_KEYS = 4096;
// Room details, removal lists, moves and asks for room details, from one
// connection a minute, as the phone allows. Each can mean a signature to check
// or a frame to send back, and nothing else held them back.
const MAX_CONTROL_FRAMES_PER_WINDOW = 60;

import { earliestRoomCreatedAt } from "./lib/room-created-at.js";
import {
  acceptsCreatorKey,
  addRoomBan,
  isPeerBannedFromRoom,
  isRoomCreatorConnection,
  normalizeCreatorKey,
  normalizeRoomBans,
  PINNED_CREATOR_KEYS,
  removeRoomBan,
  resolveCreatorKey,
} from "./lib/room-moderation.js";
import {
  checkProfileProof,
  createLink,
  displayName,
  linkId,
  makeProfileProof,
  makeTransfer,
  mergeLabels,
  nextLabel,
  takesLowerLabel,
  normalizeDeviceKey,
  normalizeLabel,
  normalizeLink,
  normalizeSharedRooms,
  normalizeTransfer,
  devicesTopic,
  devicesProof,
  checkDevicesProof,
  checkDmTicket,
  dmTicket,
} from "./lib/device-link.js";
import { checkPersonProof, makePersonProof, personKey } from "./lib/person-proof.js";
import { mergedDirectChats } from "./lib/person-chat.js";
import { checkRoomProof, roomProof } from "./lib/room-proof.js";
import { mentionsPerson, personName } from "./lib/mentions.js";
import {
  LINK_READ_TYPE, MAX_READ_FRAMES_PER_WINDOW, READ_SEND_DELAY_MS,
  laterRead, newestIn, readAlready, readFrames, readTime, takeReadFrame,
} from "./lib/read-sync.js";
import { PEER_PRESENCE_GRACE_MS } from "./lib/presence.js";
import {
  checkSignedRemovals,
  nextRemovalsVersion,
  normalizeSignedRemovals,
  pickSigningKeyPair,
  signRemovals,
} from "./lib/removal-signature.js";
import {
  currentKeyGift,
  earlierKeyChain,
  hourOf,
  makeRotatingRoomKey,
  messageKeyAt,
  newKeyChain,
  normalizeKeyChain,
  roomRotates,
  takeKeyGift,
} from "./lib/key-chain.js";
import {
  readSignedMessage,
  readSignedReaction,
  signMessage,
  signReaction,
} from "./lib/message-signature.js";
import {
  checkCreatorProof,
  checkMove,
  knownBefore,
  makeCreatorRoomKey,
  normalizeMove,
  noteKnownKey,
  signMove,
} from "./lib/room-move.js";
import {
  avatarHash,
  checkRoomDetails,
  nextDetailsVersion,
  normalizeRoomDetails,
  signRoomDetails,
} from "./lib/room-details.js";
import { lastMessageOf, newestLastMessage, previewNeedsName } from "./lib/message-preview.js";
import { buildInviteUrl, parseRoomInvite } from "./lib/invite.js";
import { isReactionEmoji, isReactionValue } from "./lib/reaction-emoji.js";
import {
  newestHits,
  queryMatcher,
  SEARCH_SCAN_PER_ROOM,
  SEARCH_SCAN_TOTAL,
  searchHit,
  searchQuery,
} from "./lib/message-search.js";

// Left next to the chat file by a restore from another of this person's
// devices, and taken on the next start. See importChatTransfer.
export const CHAT_INCOMING = "peerchat-incoming.json";

const DEFAULT_ROOM_MODERATION = {
  abuseFilter: true,
  nsfwFilter: true,
  spamRateLimit: 10,
  adultDomainFilter: true,
  explicitMediaFilter: true,
  graphicMediaFilter: true,
};
// A group's creator can turn these off too. P2P Republic, the room everyone
// starts in, keeps them on whatever its details say.
const LINK_AND_PICTURE_CHECKS = ["adultDomainFilter", "explicitMediaFilter", "graphicMediaFilter"];

// What a room's messages are checked against. directMessage is never stored
// or sent: a room says nothing about it, a direct message just is one.
function roomModerationFor(roomKey) {
  const room = savedData.rooms[roomKey];
  if (room?.isDM) return { ...DEFAULT_ROOM_MODERATION, directMessage: true };
  return room?.moderation || null;
}

function sanitizeRoomModeration(input, roomKey) {
  const out = { ...DEFAULT_ROOM_MODERATION };
  if (!input || typeof input !== "object") return out;
  for (const field of ["abuseFilter", "nsfwFilter", ...LINK_AND_PICTURE_CHECKS]) {
    if (input[field] === false) out[field] = false;
  }
  if (PINNED_CREATOR_KEYS[roomKey]) {
    for (const field of LINK_AND_PICTURE_CHECKS) out[field] = true;
  }
  if (typeof input.spamRateLimit === "number") {
    out.spamRateLimit = Math.max(1, Math.min(50, Math.floor(input.spamRateLimit)));
  }
  return out;
}

const roomFeeds = {};
const openingFeeds = new Map();
const roomSseClients = {};
const globalSseClients = [];
const joinedRooms = new Set();
// Peers whose profile carried a proof made with the link: this person's other
// devices. Saved, so their messages are still this person's after a restart,
// before they have been seen again.
const siblingIds = new Set();
const MAX_SIBLINGS = 16;
// Direct chats one person opens here without a request, on all their devices
// together. Each pair of devices makes at most one, so a person has a few;
// past this somebody is filling the list of rooms, and the rest wait as
// requests. PeerSky Mobile keeps the same.
const MAX_CHATS_PER_PERSON = 8;
const discoveryKeys = new Map();
const seenIds = new Set();
const rateCounters = new Map();
const decryptedMessageCache = new Map();
const chatTransports = new WeakMap();
const pendingPeers = new WeakMap();
// Chats read here or on another of this person's devices since their devices
// were last told, each with the connection it came from, which is not told
// again. See readChanged.
const readsDue = new Map();
let readsTimer = null;

let peers = [];
// Away from PeerSky: the screen locked, the computer asleep or idle, or another
// app in front for a while. PeerSky works that out and says so here, and each
// person in a room with us hears it. A phone in the background says the same.
let localIdle = false;
// Who said they are away, by short id. A group still counts them as online;
// their own dot says which.
const idlePeers = new Set();
// When each person's last connection went, by short id, so one back from a
// redial is still as away as they said.
const lastGoneAt = new Map();
const MAX_PRESENCE_FRAMES_PER_WINDOW = 30;
let localId = "";
let localKey = "";
// The key pair behind localKey, for signing what this device writes and the
// removal lists of rooms made here. Null until it is read from the store, and
// for good when the store does not hold the key this device connects with.
let signingKeys = null;
let signingKeysLoading = Promise.resolve();
// How a device on the local network proves who it is (see initChat).
let identityGate = null;
const LAN_IDENTITY_CONTEXT = "peersky-chat";
// How much each person has said lately, wherever it came from.
const authorRates = new Map();
// The whole key behind each short id, as connections proved them, so a key
// ground to match somebody's id cannot sign as them.
const provenKeys = new Map();
// Messages this device passed on lately, by id, for anyone who asks for one,
// and the ones it asked for, with who else has them.
const recentPasses = new Map();
const wantedIds = new Map();
// How many of those are each room's.
const wantedPerRoom = new Map();
let wantTimer = null;
let safeStore = null;
let dataPath = null;
let activeRoom = null;
// The page that has activeRoom on screen, by the id it sends, and how many
// message streams each page has open. PeerSky Desktop can close a tab before
// its page says it went, but the page's stream ends with it.
let activePage = null;
const pageStreams = new Map();
let persistTimer = null;
// How long the last write of the file took. See debouncePersist.
let persistCostMs = 0;
let peerCountTimer = null;

let chatSdk = null;

// device.label: this device's fixed label after the name ("mobile",
// "desktop2"), empty on the device the name was made on. link: the secret the
// person's devices share. See lib/device-link.js. deviceLabels: the labels the
// person's other devices were seen with, so a new one is given a free one.
// leftRooms: rooms this device left or was removed from, by when. Another of
// the person's devices offering one back is ignored until it is joined again
// here, so leaving a room on one device sticks.
// farewells: direct chats this person left, by room: the leave that went
// out, sent again to each of the other person's devices that comes online
// within FAREWELL_KEPT_MS. See keepFarewell.
let savedData = { profile: {}, rooms: {}, peerProfiles: {}, blockedPeers: {}, device: { label: "" }, deviceLabels: [], link: null, leftRooms: {}, farewells: {} };
const MAX_LEFT_ROOMS = 1000;

function isValidRoomKey(k) {
  return typeof k === "string" && /^[a-f0-9]{64}$/i.test(k);
}

function clamp(s, max) {
  return (typeof s === "string" ? s : "").slice(0, max);
}

const USERNAME_ALLOWED_RE = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;

function parseProfileUsername(raw) {
  if (typeof raw !== "string") return "";
  const t = raw.trim().replace(/\s+/g, " ");
  if (!t) return "";
  if (t.length > 50 || !USERNAME_ALLOWED_RE.test(t)) return null;
  return t;
}

// The name everyone sees: the profile name with this device's fixed label.
function myName() {
  return displayName(savedData.profile?.username || "", savedData.device?.label);
}

function normPeerId(id) {
  return clamp(String(id ?? ""), MAX_SENDER_LEN).toLowerCase();
}

// Blocking closes direct messages only. A blocked peer stays visible in any
// room you share, the same as every other messenger. A block covers every
// device of the person, once a device proves whose it is: blocked on one, their
// other desktop sent the request straight back.
function isPeerBlocked(peerId) {
  const id = normPeerId(peerId);
  if (!id) return false;
  if (savedData.blockedPeers?.[id]) return true;
  const persons = new Set(Object.values(savedData.blockedPeers || {}).map((entry) => entry.person).filter(Boolean));
  if (!persons.size) return false;
  const person = personOf(id);
  return !!person && persons.has(person);
}

function listBlockedPeers() {
  return Object.values(savedData.blockedPeers || {})
    .sort((a, b) => (b.blockedAt || 0) - (a.blockedAt || 0));
}

function sanitizeBlockedPeers(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const entry of Object.values(raw)) {
    const peerId = normPeerId(entry?.peerId);
    if (!peerId || peerId === normPeerId(localId)) continue;
    const person = typeof entry?.person === "string" && /^[0-9a-f]{64}$/.test(entry.person) ? entry.person : "";
    out[peerId] = {
      peerId,
      username: clamp(entry?.username, MAX_NAME_LEN) || peerId,
      blockedAt: Number.isFinite(entry?.blockedAt) ? entry.blockedAt : Date.now(),
      ...(person && { person }),
    };
    if (Object.keys(out).length >= MAX_BLOCKED_PEERS) break;
  }
  return out;
}

// A list grown past the cap by an older version is cut back when it loads.
function capStoredMembers(members) {
  if (!members || typeof members !== "object") return members;
  const ids = Object.keys(members);
  if (ids.length <= MAX_STORED_MEMBERS) return members;
  return Object.fromEntries(ids.slice(0, MAX_STORED_MEMBERS).map((id) => [id, members[id]]));
}

function normalizePersistedDmIds() {
  let changed = false;
  for (const r of Object.values(savedData.rooms)) {
    if (r.isDM && r.dmWith) {
      const n = normPeerId(r.dmWith);
      if (n !== r.dmWith) { r.dmWith = n; changed = true; }
    }
  }
  const pend = savedData.pendingDMs;
  if (pend) {
    for (const p of Object.values(pend)) {
      if (p.fromId) {
        const n = normPeerId(p.fromId);
        if (n !== p.fromId) { p.fromId = n; changed = true; }
      }
    }
  }
  if (changed) persistData();
}

function sanitizeAvatar(v) {
  if (v == null || v === "") return null;
  if (typeof v !== "string") return null;
  if (!v.startsWith("data:image/")) return null;
  if (v.length > MAX_AVATAR_B64) return null;
  return v;
}

function checkRate(key) {
  const now = Date.now();
  const e = rateCounters.get(key);
  if (!e || now > e.r) {
    rateCounters.set(key, { c: 1, r: now + RATE_WINDOW_MS });
    return true;
  }
  if (e.c >= RATE_MAX) return false;
  e.c++;
  return true;
}

function trackId(id) {
  if (seenIds.has(id)) return false;
  seenIds.add(id);
  if (seenIds.size > SEEN_CAP) seenIds.delete(seenIds.values().next().value);
  return true;
}

// The swarm topic is announced to DHT nodes in the clear, so it must not be
// the room key or anything the message key can be derived from. Topic and
// message key are separate KDF outputs over the same secret.
const TOPIC_CONTEXT = "peersky-chat:topic:";
const MESSAGE_KEY_CONTEXT = "peersky-chat:key:";
// Pre-separation derivation, when the room key was itself the topic. Kept for
// decryption only so history written by older builds stays readable.
const LEGACY_MESSAGE_KEY_CONTEXT = "peersky-chat:";

export function deriveTopic(roomKey) {
  return createHash("sha256").update(TOPIC_CONTEXT + roomKey).digest();
}

export function deriveMessageKey(roomKey) {
  return createHash("sha256").update(MESSAGE_KEY_CONTEXT + roomKey).digest();
}

function deriveLegacyMessageKey(roomKey) {
  return createHash("sha256").update(LEGACY_MESSAGE_KEY_CONTEXT + roomKey).digest();
}

// The chain a room's messages are sealed with, or null for a room that seals
// with its room key, as every room did before chains. See lib/key-chain.js.
function roomChainFor(roomKey) {
  if (!roomRotates(roomKey)) return null;
  return normalizeKeyChain(savedData.rooms?.[roomKey]?.chain);
}

// Sealed with the hour's key in a room with a chain, and the hour goes with it
// as e. Any other room, or this one before its chain has reached this device,
// seals with the room key as before.
export function encryptMsg(text, roomKey, now = Date.now()) {
  const chain = roomChainFor(roomKey);
  const e = chain ? hourOf(now) : null;
  const hourKey = chain ? messageKeyAt(chain, e) : null;
  const k = hourKey || deriveMessageKey(roomKey);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  let ct = c.update(text, "utf8", "hex");
  ct += c.final("hex");
  return { ct, iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ...(hourKey && { e }) };
}

function openMsg(ct, iv, tag, key) {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
  d.setAuthTag(Buffer.from(tag, "hex"));
  let pt = d.update(ct, "hex", "utf8");
  pt += d.final("utf8");
  return pt;
}

export function decryptMsg(ct, iv, tag, roomKey, e) {
  // Sealed with one hour's key. Before the first hour this device holds, it
  // cannot be opened, which is the point: a key given later reads nothing older.
  if (e !== undefined && e !== null) {
    const hourKey = Number.isSafeInteger(e) ? messageKeyAt(roomChainFor(roomKey), e) : null;
    if (!hourKey) throw new Error("no key for that hour");
    return openMsg(ct, iv, tag, hourKey);
  }
  try {
    return openMsg(ct, iv, tag, deriveMessageKey(roomKey));
  } catch (err) {
    try {
      // GCM authentication means this only opens genuine pre-separation
      // ciphertext, never a forgery.
      return openMsg(ct, iv, tag, deriveLegacyMessageKey(roomKey));
    } catch {
      throw err;
    }
  }
}

function enc4disk(v) {
  if (!safeStore?.isEncryptionAvailable?.()) return v;
  try { return safeStore.encryptString(v).toString("base64"); } catch { return v; }
}

function dec4disk(v) {
  if (!safeStore?.isEncryptionAvailable?.()) return v;
  try { return safeStore.decryptString(Buffer.from(v, "base64")); } catch { return v; }
}

const DATA_VERSION = 1;

// The whole file is locked with the system's safe storage (the Keychain,
// DPAPI or the keyring), in the form PeerSky locks its private drive key in
// (src/backup/sealed-file.js there), so a backup opens this file as it opens
// those and carries it to another computer. Room keys and the link were
// locked one by one before, but each room's key was also its name in the
// list, in the clear, and a room's hourly key chain was not locked at all:
// anyone who copied the profile folder could read every room. Inside the
// locked file nothing is locked again ("plain"). Where the system has no real
// safe storage, as on Linux with no keyring, the file is written as before.
const SEALED_MARK = "peersky-sealed";
// Set when the file is locked and will not open on this computer: then it is
// never written over, which would lose every room on it.
let dataLocked = false;

function canSealFile() {
  try {
    if (!safeStore?.isEncryptionAvailable?.()) return false;
    if (typeof safeStore.getSelectedStorageBackend === "function" &&
        safeStore.getSelectedStorageBackend() === "basic_text") return false;
    return true;
  } catch {
    return false;
  }
}

function isSealedFile(raw) {
  return !!raw && raw[SEALED_MARK] === 1 && typeof raw.data === "string";
}

// PeerSky beta 30 and older read a locked file as the oldest form of the file,
// a bare list of rooms, and saved it back as two rooms: "peersky-sealed", and
// "data" with the locked text spread over its fields, a letter each. Every
// room and the name looked gone. The locked text is all there, so it is put
// back together and opened, as many times as it was folded.
function lockedTextFromOldRead(raw) {
  const rooms = raw && typeof raw === "object" ? (raw.rooms || raw) : null;
  const data = rooms?.data;
  if (!rooms?.[SEALED_MARK] || !data || typeof data !== "object") return null;
  let text = "";
  for (let i = 0; Object.hasOwn(data, i) && typeof data[i] === "string"; i++) text += data[i];
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? text : null;
}

function unfoldOldRead(raw) {
  let unfolded = null;
  for (let depth = 0; depth < 8; depth++) {
    const text = lockedTextFromOldRead(raw);
    if (!text) break;
    try {
      raw = JSON.parse(safeStore.decryptString(Buffer.from(text, "base64")));
    } catch {
      break;
    }
    unfolded = raw;
  }
  return unfolded;
}

function loadData() {
  if (!dataPath) return;
  try {
    if (!existsSync(dataPath)) return;
    let raw = JSON.parse(readFileSync(dataPath, "utf8"));
    const sealed = isSealedFile(raw);
    if (sealed) {
      try {
        raw = JSON.parse(safeStore.decryptString(Buffer.from(raw.data, "base64")));
      } catch (err) {
        dataLocked = true;
        console.error("[chat] The PeerChat file is locked with another computer's safe storage and did not open; it is left as it is:", err?.message || err);
        return;
      }
    }
    // Open now, so written to again: one that would not open at the start
    // can open on a later try (chatDataLocked).
    dataLocked = false;
    const unfolded = unfoldOldRead(raw);
    if (unfolded) {
      raw = unfolded;
      console.warn("[chat] An older PeerSky had read this file wrong; its rooms are back");
    }
    // Inside a locked file the keys are not under a lock of their own.
    const open = raw.plain === true ? (v) => v : dec4disk;

    if (raw.rooms) {
      savedData.profile = raw.profile || {};
      savedData.peerProfiles = raw.peerProfiles || {};
      savedData.pendingDMs = raw.pendingDMs || {};
      savedData.blockedPeers = sanitizeBlockedPeers(raw.blockedPeers);
      savedData.device = { label: normalizeLabel(raw.device?.label) };
      savedData.deviceLabels = mergeLabels(raw.deviceLabels);
      // Kept like the room keys. On another computer the keychain cannot open
      // it, and the transfer that brought this file carries it again.
      savedData.link = raw.link && typeof raw.link.key === "string"
        ? normalizeLink({ ...raw.link, key: open(raw.link.key) })
        : null;
      savedData.leftRooms = sanitizeLeftRooms(raw.leftRooms);
      savedData.farewells = {};
      for (const value of Object.values(raw.farewells && typeof raw.farewells === "object" ? raw.farewells : {})) {
        const roomKey = typeof value?.roomKey === "string" ? String(open(value.roomKey) || "").toLowerCase() : "";
        if (!isValidRoomKey(roomKey) || !Number.isSafeInteger(value.at) || Date.now() - value.at > FAREWELL_KEPT_MS) continue;
        if (typeof value.id !== "string" || !value.id || value.id.length > 128) continue;
        if (Object.keys(savedData.farewells).length >= MAX_FAREWELLS) break;
        savedData.farewells[roomKey] = { at: value.at, id: value.id, username: clamp(value.username, MAX_NAME_LEN) };
      }
      if (savedData.link && Array.isArray(raw.siblings)) {
        for (const id of raw.siblings.slice(0, MAX_SIBLINGS)) {
          if (typeof id === "string" && /^[0-9a-f]{8,64}$/i.test(id)) siblingIds.add(id.toLowerCase());
        }
      }
      for (const [id, r] of Object.entries(raw.rooms)) {
        savedData.rooms[id] = { ...r, roomKey: open(r.roomKey) };
      }
    } else {
      for (const [id, r] of Object.entries(raw)) {
        savedData.rooms[id] = { ...r, roomKey: open(r.roomKey) };
      }
    }

    // Rooms created before configurable moderation carry no settings, and ones
    // from before the link and picture checks carry only some. Without a
    // backfill they report null, which the UI shows as "Default settings" and
    // which every filter reads as "not disabled", so the room looks unconfigured
    // and unconfigurable at the same time.
    for (const [id, room] of Object.entries(savedData.rooms)) {
      room.moderation = sanitizeRoomModeration(room.moderation, id);
      room.members = capStoredMembers(room.members);
    }

    // A file from before the lock is locked now, not at its next change.
    if (unfolded || (raw.v || 0) < DATA_VERSION || (!sealed && canSealFile())) persistData();
    normalizePersistedDmIds();
  } catch (err) {
    console.error("[chat] Load failed:", err.message);
  }
}

function sanitizeLeftRooms(raw) {
  const out = {};
  const entries = Object.entries(raw && typeof raw === "object" ? raw : {})
    .filter(([roomKey, at]) => isValidRoomKey(roomKey) && Number.isSafeInteger(at) && at > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_LEFT_ROOMS);
  for (const [roomKey, at] of entries) out[roomKey.toLowerCase()] = at;
  return out;
}

function markRoomLeft(roomKey) {
  savedData.leftRooms = sanitizeLeftRooms({ ...(savedData.leftRooms || {}), [roomKey]: Date.now() });
}

function clearRoomLeft(roomKey) {
  if (savedData.leftRooms?.[roomKey]) delete savedData.leftRooms[roomKey];
}

function persistData() {
  if (!dataPath || dataLocked) return;
  const startedAt = Date.now();
  try {
    const seal = canSealFile();
    // Under the file's lock, or each under its own where there is none.
    const lock = seal ? (v) => v : enc4disk;
    const out = {
      v: DATA_VERSION,
      ...(seal ? { plain: true } : {}),
      profile: savedData.profile,
      peerProfiles: savedData.peerProfiles,
      pendingDMs: savedData.pendingDMs || {},
      blockedPeers: savedData.blockedPeers || {},
      device: { label: savedData.device?.label || "" },
      deviceLabels: mergeLabels(savedData.deviceLabels),
      link: savedData.link ? { ...savedData.link, key: lock(savedData.link.key) } : null,
      leftRooms: savedData.leftRooms || {},
      farewells: Object.fromEntries(Object.entries(savedData.farewells || {}).map(([roomKey, farewell]) => [
        wireTopic(roomKey),
        { roomKey: lock(roomKey), at: farewell.at, id: farewell.id, username: farewell.username || "" },
      ])),
      siblings: [...siblingIds].slice(0, MAX_SIBLINGS),
      rooms: {},
    };
    for (const [id, r] of Object.entries(savedData.rooms)) {
      out.rooms[id] = { ...r, roomKey: lock(r.roomKey) };
    }
    const text = seal
      ? JSON.stringify({ [SEALED_MARK]: 1, data: safeStore.encryptString(JSON.stringify(out)).toString("base64") })
      : JSON.stringify(out, null, 2);
    // Whole or not at all: a write cut short left a file nothing could read.
    const temporary = `${dataPath}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, dataPath);
      persistCostMs = Date.now() - startedAt;
    } finally {
      try { rmSync(temporary, { force: true }); } catch {}
    }
  } catch (err) {
    console.error("[chat] Save failed:", err.message);
  }
}

function debouncePersist() {
  if (persistTimer) return;
  const delay = Math.min(PERSIST_MAX_DELAY_MS, Math.max(PERSIST_DELAY_MS, persistCostMs * PERSIST_COST_SHARE));
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistData();
  }, delay);
}

function prunePeers() {
  const n = peers.length;
  peers = peers.filter((p) => !p.conn.destroyed);
  return peers.length !== n;
}

function sendPeerCount() {
  prunePeers();
  const n = new Set(peers.map((peer) => peer.fullId || peer.id)).size;
  for (const streams of Object.values(roomSseClients)) {
    for (const s of streams) {
      try { s.write(`event: peersCount\ndata: ${n}\n\n`); } catch {}
    }
  }
  broadcastGlobal("peersCount", { count: n });
}

function broadcastPeerCountNow() {
  if (peerCountTimer) { clearTimeout(peerCountTimer); peerCountTimer = null; }
  sendPeerCount();
}

function broadcastPeerCountDelayed() {
  if (peerCountTimer) clearTimeout(peerCountTimer);
  peerCountTimer = setTimeout(() => { peerCountTimer = null; sendPeerCount(); }, 3000);
}

function relayToMatchingPeers(payload, matches) {
  const dead = [];
  const delivered = new Set();
  for (let i = peers.length - 1; i >= 0; i--) {
    if (peers[i].conn.destroyed) { dead.push(i); continue; }
    if (!matches(peers[i])) continue;
    const identity = peers[i].fullId || peers[i].id;
    if (delivered.has(identity)) continue;
    try {
      writeToConnection(peers[i].conn, payload);
      delivered.add(identity);
    } catch {
      dead.push(i);
    }
  }
  if (dead.length) {
    peers = peers.filter((_, i) => !dead.includes(i));
    broadcastPeerCountDelayed();
  }
}

// A room's key never goes over the wire. Frames name a room by its topic, which
// only means something to someone who already holds the key. The two
// exceptions hand a key over on purpose: a direct-message invite, sent to the
// one person it is with, and the rooms one person's devices pass between
// themselves.
const KEY_HANDOFF_TYPES = new Set(["dm-invite", "link-rooms"]);

function wireTopic(roomKey) {
  return topicHex(deriveTopic(roomKey.toLowerCase()));
}

function toWire(frame) {
  if (!frame || typeof frame !== "object" || KEY_HANDOFF_TYPES.has(frame.type)) return frame;
  const out = { ...frame };
  if ("roomKey" in out) {
    if (isValidRoomKey(out.roomKey)) out.room = wireTopic(out.roomKey);
    delete out.roomKey;
  }
  if (out.type === "profile" && Array.isArray(out.rooms)) {
    out.rooms = out.rooms.filter(isValidRoomKey).map(wireTopic);
  }
  return out;
}

// The other way: a room a peer names by topic is one of ours or nothing, and a
// key it names outright is ignored outside the two handoffs.
function fromWire(frame) {
  if (!frame || typeof frame !== "object") return null;
  if (KEY_HANDOFF_TYPES.has(frame.type) || frame.type === "topics") return frame;
  delete frame.roomKey;
  if ("room" in frame) {
    const roomKey = typeof frame.room === "string" ? discoveryKeys.get(frame.room.toLowerCase()) : "";
    if (!roomKey) return null;
    frame.roomKey = roomKey;
    delete frame.room;
  }
  if (frame.type === "profile" && Array.isArray(frame.rooms)) {
    frame.rooms = frame.rooms
      .map((topic) => (typeof topic === "string" ? discoveryKeys.get(topic.toLowerCase()) : ""))
      .filter(Boolean);
  }
  return frame;
}

function writeToConnection(conn, payload) {
  const transport = chatTransports.get(conn);
  if (!transport) throw new Error("Chat transport is not open");
  const wire = String(payload).split("\n").map((line) => {
    if (!line) return line;
    try { return JSON.stringify(toWire(JSON.parse(line))); } catch { return ""; }
  }).join("\n");
  return transport.send(wire);
}

function relayToRoom(roomKey, payload) {
  relayToMatchingPeers(
    payload,
    (peer) => peerSharesRoom(peer, roomKey) && !isPeerRemovedFromRoom(roomKey, peer),
  );
}

/**
 * Removing people from a room, mirroring mobile so the two agree on the wire.
 *
 * Only whoever made the room can do it, and a removal is checked against the
 * connection it arrived on rather than anything claimed in the payload. See
 * lib/room-moderation.js for why the short creator id is not good enough.
 */
function isRoomCreator(roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room) return false;
  const creatorKey = resolveCreatorKey(roomKey, room.creatorKey);
  // A room made before any of this has no key on record. Its host is still its
  // host locally, which is what lets them fill the key in.
  return creatorKey ? creatorKey === localKey : room.isHost === true;
}

function isPeerRemovedFromRoom(roomKey, peer) {
  const bans = savedData.rooms?.[roomKey]?.bans;
  if (!bans?.length) return false;
  return isPeerBannedFromRoom(bans, { peerId: peer.id, connectionKey: peer.fullId });
}

/**
 * By id alone, for the member list and for history somebody else relays.
 *
 * Weaker than the connection check: a ban held by key cannot be matched against
 * an id, so it only catches what the room already knows about them.
 */
function isPeerIdRemovedFromRoom(roomKey, peerId) {
  const bans = savedData.rooms?.[roomKey]?.bans;
  if (!bans?.length) return false;
  return isPeerBannedFromRoom(bans, { peerId });
}

/**
 * The line in the room saying somebody was removed.
 *
 * Written by each peer that honours the removal rather than relayed, so it
 * appears exactly where the removal took effect and cannot be forged by
 * somebody who is not the creator.
 */
// The person a member is, by the person key their own profile proved over
// their own connection (lib/person-proof.js), or "".
function personOf(peerId) {
  const id = normPeerId(peerId);
  if (!id) return "";
  const connected = peers.find((peer) => peer.id === id && peer.person);
  return connected?.person || savedData.peerProfiles?.[id]?.person || "";
}

function ownPersonKey() {
  return savedData.link ? personKey(savedData.link) : "";
}

// Every device known to be this person, by a proof that checked out.
function devicesOfPerson(person) {
  if (!person) return [];
  const ids = new Set();
  for (const [id, profile] of Object.entries(savedData.peerProfiles || {})) {
    if (profile?.person === person) ids.add(normPeerId(id));
  }
  for (const peer of peers) if (peer.person === person) ids.add(peer.id);
  ids.delete(normPeerId(localId));
  ids.delete("");
  return [...ids];
}

// Kept here only: a device of this person that turns up later goes too.
const MAX_REMOVED_PERSONS = 64;
const PERSON_KEY = /^[0-9a-f]{64}$/;

function rememberRemovedPerson(room, person) {
  const kept = Array.isArray(room.removedPersons) ? room.removedPersons : [];
  room.removedPersons = [person, ...kept.filter((removed) => removed !== person && PERSON_KEY.test(removed))]
    .slice(0, MAX_REMOVED_PERSONS);
}

// Out of the room, each by their own removal, the full key wherever it is
// known. The list goes to everyone, and the room moves to a new key that none
// of them hears.
function removeFromRoom(roomKey, ids) {
  const room = savedData.rooms[roomKey];
  const own = normPeerId(localId);
  const targets = ids.map(normPeerId).filter((id) => id && id !== own);
  if (!room || !targets.length) return null;
  for (const id of targets) {
    const connected = peers.find((peer) => peer.id === id && peerSharesRoom(peer, roomKey));
    const profile = savedData.peerProfiles?.[id];
    const name = room.members?.[id]?.username || profile?.username || "";
    // The name goes with the removal, for anyone in the room who never met them.
    room.bans = addRoomBan(room.bans, { id, key: connected?.fullId || profile?.fullKey || "", name });
    if (room.members?.[id]) delete room.members[id];
    appendRemovalNotice(roomKey, id, name);
  }
  unsignRemovals(room);
  broadcastRoomBans(roomKey);
  persistData();
  emitRoomUpdate(roomKey);
  return moveRoom(roomKey);
}

// A device of somebody this device removed, proving it is theirs: out of every
// room of ours they were removed from.
function removeLateDevices(peerId, person) {
  const id = normPeerId(peerId);
  for (const [roomKey, room] of Object.entries(savedData.rooms)) {
    if (!Array.isArray(room.removedPersons) || !room.removedPersons.includes(person)) continue;
    if (!isRoomCreator(roomKey)) continue;
    if ((room.bans || []).some((ban) => ban.id === id)) continue;
    removeFromRoom(roomKey, [id]);
  }
}

function appendRemovalNotice(roomKey, peerId, username, at = Date.now()) {
  const room = savedData.rooms?.[roomKey];
  const name = clamp(username, MAX_NAME_LEN) ||
    room?.members?.[peerId]?.username ||
    savedData.peerProfiles?.[peerId]?.username ||
    peerId;
  // By name, because "the creator" tells nobody in the room who that was.
  const by = isRoomCreator(roomKey)
    ? (myName() || localId)
    : (room?.createdByName || room?.createdBy || "whoever made the room");
  return appendToFeed(roomKey, {
    id: `removed-${roomKey}-${peerId}-${at}`,
    type: "system",
    moderationNotice: true,
    text: `${name} was removed from the room by ${by}`,
    ts: at,
  }).catch(() => {});
}

function isRemovedFromRoom(roomKey) {
  const bans = savedData.rooms?.[roomKey]?.bans;
  if (!bans?.length || isRoomCreator(roomKey)) return false;
  return isPeerBannedFromRoom(bans, { peerId: localId, connectionKey: localKey });
}

// The network key's pair: given by PeerSky when it connects with keys of its
// own, otherwise the store's, which is the one hyper-sdk connects with.
async function loadSigningKeys(sdk, options) {
  const candidates = [options.keyPair];
  try {
    if (typeof sdk.corestore?.createKeyPair === "function") candidates.push(await sdk.corestore.createKeyPair("noise"));
  } catch {}
  signingKeys = pickSigningKeyPair(localKey, candidates);
}

// Who is on the other end of a local network connection, if they share a
// room with this device (a left direct chat counts, so its leave can still
// reach them) or are another of this person's devices. Null otherwise: they
// learn nothing about who this is either. Started at once, with the signing
// keys still loading if need be, as the other side's gate is refused while
// this side has none open.
async function identifyOnLan(conn) {
  const keyPair = signingKeysLoading.then(() => signingKeys);
  const result = await identityGate(conn, { keyPair, secrets: lanSecrets(), context: LAN_IDENTITY_CONTEXT });
  return result?.publicKey || null;
}

function lanSecrets() {
  const keys = new Set([...Object.keys(savedData.rooms || {}), ...Object.keys(savedData.farewells || {})]);
  const secrets = [...keys].filter(isValidRoomKey).map((key) => b4a.from(key, "hex"));
  if (savedData.link?.key) secrets.push(b4a.from(savedData.link.key, "hex"));
  return secrets;
}

// The creator's list, signed, so anybody in the room can pass it on. A list
// from before lists were signed is signed the first time it goes out, and a
// list the creator just changed gets a new version.
function signedRemovalsFor(roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room) return null;
  const held = normalizeSignedRemovals(room.bansSigned);
  if (held.sig) return held;
  if (!signingKeys || !isRoomCreator(roomKey)) return null;
  const version = nextRemovalsVersion(held.v);
  const sig = signRemovals({ topic: wireTopic(roomKey), version, bans: room.bans, keyPair: signingKeys });
  if (!sig) return null;
  room.bansSigned = { v: version, sig };
  debouncePersist();
  return room.bansSigned;
}

// A list changed here, by the creator: the old signature no longer fits it.
// The version stays, so the next one is later.
function unsignRemovals(room) {
  room.bansSigned = { v: normalizeSignedRemovals(room.bansSigned).v, sig: "" };
}

// The secret that shows who made a room, when this device holds one that
// checks out against the creator key it trusts. See lib/room-move.js.
function creatorProofFor(roomKey) {
  const room = savedData.rooms?.[roomKey];
  const creatorKey = resolveCreatorKey(roomKey, room?.creatorKey);
  return room?.creatorProof && creatorKey && checkCreatorProof(roomKey, creatorKey, room.creatorProof)
    ? room.creatorProof
    : "";
}

// An invite to a room: its key, and who made it when this device has a creator
// key for it, with the secret that shows it when this device holds one that
// checks out. A direct message never says, and P2P Republic's creator key
// ships with the app, so its invite is the key alone. See lib/invite.js.
function inviteLinkFor(roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room || room.isDM || normalizeCreatorKey(PINNED_CREATOR_KEYS[roomKey])) return buildInviteUrl(roomKey);
  const creator = normalizeCreatorKey(room.creatorKey) || (room.isHost ? localKey : "");
  return buildInviteUrl(roomKey, creator, creator ? creatorProofFor(roomKey) : "");
}

// Whether the creator key held for a room is settled: pinned in the app, or
// shown by the secret that made the room's key out of it. Any other key was
// only announced, by whoever said first on their own connection that they made
// the room, or by an invite without the secret, and a key shown with the
// secret replaces it. Two keys cannot both make one room key, so a shown key
// is never replaced.
function creatorKeySettled(roomKey, room) {
  if (normalizeCreatorKey(PINNED_CREATOR_KEYS[roomKey])) return true;
  return !!room?.creatorProof && checkCreatorProof(roomKey, room.creatorKey, room.creatorProof);
}

// The creator key from anyone in the room, when it comes with the secret that
// made the room's key out of it. Before this, only the creator's own connection
// could say who made a room, so in a room bigger than one device's connections
// most members never learned it, and dropped every removal list as unchecked.
// It replaces a key that was only announced: whoever announced that one did
// not make the room, and the first to say so used to keep it for good.
// True when the room learned something.
function takeCreatorProof(roomKey, room, announcedKey, proof) {
  if (room.isDM) return false;
  const key = normalizeCreatorKey(announcedKey);
  if (!key || !checkCreatorProof(roomKey, key, proof)) return false;
  const held = resolveCreatorKey(roomKey, room.creatorKey);
  if (held && held !== key) {
    if (creatorKeySettled(roomKey, room)) return false;
    dropAnnouncedCreator(roomKey, room, key);
  }
  let changed = false;
  if (room.creatorKey !== key) { room.creatorKey = key; changed = true; }
  if (room.creatorProof !== proof.toLowerCase()) { room.creatorProof = proof.toLowerCase(); changed = true; }
  // The short id is a label, and whoever said it first may have been wrong.
  if (room.createdBy !== key.slice(0, 8)) { room.createdBy = key.slice(0, 8); changed = true; }
  return changed;
}

// What a creator key that was only announced signed here counts for nothing
// once another key is shown to have made the room: the room's details and what
// they set, its removal list, the name it came with, and a move it made. Its
// details may carry any version, so they are dropped rather than outnumbered,
// and the real creator's come again from anyone in the room. The room is as a
// new join has it until they do, its filters on.
function dropAnnouncedCreator(roomKey, room, provenKey) {
  if (normalizeRoomDetails(room.details)) {
    room.name = roomKey.slice(0, 8) + "...";
    room.bio = "";
    room.link = "";
    room.avatar = null;
  }
  delete room.details;
  room.moderation = { ...DEFAULT_ROOM_MODERATION };
  room.bans = [];
  room.bansSigned = { v: 0, sig: "" };
  room.createdByName = "";
  undoMoveNotBy(roomKey, room, provenKey);
}

// A move this room followed that its creator did not sign came from whoever
// was taken for the creator before. The rooms that move made here go, as
// leaving them would but without telling anyone, and the room is the one
// shown again, on the page too: it follows the event back as it follows a
// move.
function undoMoveNotBy(roomKey, room, creatorKey) {
  if (!room.movedTo) return;
  const hop = normalizeMove(room.movedTo);
  if (hop && checkMove({ fromTopic: wireTopic(roomKey), creatorKey, move: hop, topicOf: wireTopic })) return;
  const made = [];
  let from = roomKey;
  let next = room.movedTo.to;
  for (let i = 0; i < MAX_MOVES && next && savedData.rooms[next]?.movedFrom === from; i++) {
    made.push(next);
    from = next;
    next = savedData.rooms[next].movedTo?.to;
  }
  delete room.movedTo;
  const shown = made.includes(activeRoom);
  for (const key of made) {
    dropRoomLocally(chatSdk, key).catch(() => {});
    broadcastGlobal("room-moved", { from: key, to: roomKey });
  }
  if (shown) activeRoom = roomKey;
  persistData();
}

// Who made the room, from an invite to it: taken when this device does not
// know yet, and with the secret, by the same rule as from anyone in the room.
// See lib/invite.js.
function takeInviteCreator(roomKey, invite) {
  const room = savedData.rooms[roomKey];
  if (!room || room.isDM || !invite?.creatorKey) return;
  const held = resolveCreatorKey(roomKey, room.creatorKey);
  if (invite.creatorProof) {
    takeCreatorProof(roomKey, room, invite.creatorKey, invite.creatorProof);
  } else if (!held) {
    room.creatorKey = invite.creatorKey;
    room.createdBy = invite.creatorKey.slice(0, 8);
  }
  if (resolveCreatorKey(roomKey, room.creatorKey) === held) return;
  creatorKeyChanged(roomKey);
  persistData();
  emitRoomUpdate(roomKey);
}

// The room has a creator key it did not have before, learned or put in place
// of one only announced: what waited for one is checked against it, and the
// room's details go on through the room so others learn it too. True when
// waiting details were taken.
function creatorKeyChanged(roomKey, exceptConn = null) {
  applyPendingBans(roomKey);
  const tookDetails = applyPendingDetails(roomKey);
  if (creatorProofFor(roomKey)) broadcastRoomMeta(roomKey, exceptConn);
  // Only now, with the real creator's removals in place, so nobody they
  // removed is let in on the way.
  letInHeldPeers(roomKey);
  return tookDetails;
}

// Everyone held out of a room while it had moved, who proved it on their
// connection, let in once it has not: a move undone because whoever made it
// was wrongly taken for the creator. Not anybody the creator removed.
function letInHeldPeers(roomKey) {
  if (savedData.rooms[roomKey]?.movedTo) return;
  for (const peer of peers) {
    if (!peer.closedRooms?.has(roomKey) || isPeerRemovedFromRoom(roomKey, peer)) continue;
    peer.closedRooms.delete(roomKey);
    if (peerSharesRoom(peer, roomKey)) continue;
    peer.rooms.push(roomKey);
    noteKnown(roomKey, peer.fullId);
    shareRoomsWith(peer.conn, [roomKey]);
  }
}

// A signed removal list that came before this device knew who made the room,
// or that did not check out against a key somebody only announced, checked
// now. It used to be dropped, and the next one came only with the next
// removal. One that still does not check out against an announced key waits
// on, since a proof can still replace that key.
function applyPendingBans(roomKey, exceptConn = null) {
  const room = savedData.rooms?.[roomKey];
  const pending = room?.pendingBans;
  const creatorKey = resolveCreatorKey(roomKey, room?.creatorKey);
  if (!pending || !creatorKey) return;
  const signed = normalizeSignedRemovals(pending.signed);
  const checks = checkSignedRemovals({ topic: wireTopic(roomKey), creatorKey, bans: pending.bans, signed });
  if (!checks && !creatorKeySettled(roomKey, room)) return;
  delete room.pendingBans;
  if (!checks || signed.v <= normalizeSignedRemovals(room.bansSigned).v) return;
  applyRoomBans(roomKey, pending.bans);
  room.bansSigned = signed;
  persistData();
  emitRoomUpdate(roomKey);
  broadcastRoomBans(roomKey, exceptConn);
}

/**
 * A room's details, signed by the person who made it, so they can change them
 * and everyone in the room takes the change. See lib/room-details.js.
 */

// This device's signature on a room it made, over the details it has now.
function signDetails(roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room || room.isDM || !signingKeys || !isRoomCreator(roomKey)) return null;
  const details = signRoomDetails({
    topic: wireTopic(roomKey),
    v: nextDetailsVersion(room.details),
    name: room.name || "",
    bio: room.bio || "",
    link: room.link || "",
    avatar: room.avatar || "",
    moderation: sanitizeRoomModeration(room.moderation, roomKey),
    keyPair: signingKeys,
  });
  if (details) room.details = details;
  return details;
}

// The signed details that go out with a room: the creator's, signed the first
// time if this device made a room before any were.
function roomDetailsFor(roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room || room.isDM) return null;
  const held = normalizeRoomDetails(room.details);
  if (held) return held;
  if (!signDetails(roomKey)) return null;
  debouncePersist();
  return room.details;
}

// Signed details from anyone in the room, taken when the creator signed them
// for this room and they are newer than the ones here. Before the creator key
// is known they wait, as a removal list does, and so do ones that do not check
// out against a key that was only announced: a proof can still replace that
// key, and the details held may be its at any version. True when anything
// changed.
function takeRoomDetails(roomKey, room, raw, avatar) {
  const details = normalizeRoomDetails(raw);
  if (!details || room.isDM) return false;
  const held = normalizeRoomDetails(room.details);
  const creatorKey = resolveCreatorKey(roomKey, room.creatorKey);
  const settled = !!creatorKey && creatorKeySettled(roomKey, room);
  if (settled && held && held.v > details.v) return false;
  if (!creatorKey || !checkRoomDetails({ topic: wireTopic(roomKey), creatorKey, details })) {
    if (settled) return false;
    const waiting = normalizeRoomDetails(room.pendingDetails?.details);
    if (!waiting || waiting.v < details.v) room.pendingDetails = { details, avatar: sanitizeAvatar(avatar) };
    return false;
  }
  if (held && held.v > details.v) return false;
  // The picture travels beside the details, so only one that matches what was
  // signed is taken. These same details can bring it later from somebody else.
  const picture = sanitizeAvatar(avatar);
  const pictureFits = !!picture && avatarHash(picture) === details.avatar;
  if (held && held.v === details.v) {
    if (!details.avatar || !pictureFits || avatarHash(room.avatar || "") === details.avatar) return false;
    room.avatar = picture;
    return true;
  }
  room.details = details;
  room.name = clamp(details.name, MAX_NAME_LEN) || room.name;
  room.bio = clamp(details.bio, MAX_BIO_LEN);
  room.link = clamp(details.link, MAX_LINK_LEN) || "";
  room.moderation = sanitizeRoomModeration(details.moderation, roomKey);
  if (!details.avatar) room.avatar = null;
  else if (pictureFits) room.avatar = picture;
  return true;
}

// Signed details that came before this device knew who made the room.
function applyPendingDetails(roomKey) {
  const room = savedData.rooms?.[roomKey];
  const pending = room?.pendingDetails;
  if (!pending || !resolveCreatorKey(roomKey, room.creatorKey)) return false;
  delete room.pendingDetails;
  return takeRoomDetails(roomKey, room, pending.details, pending.avatar);
}

/**
 * Rooms that move to a new key when somebody is removed. See lib/room-move.js.
 *
 * The old room stays here, under its old key, for two things only: its history,
 * shown with the new room's, and anyone who was offline when it moved, who
 * hears where it went when they come back, if they proved the room on a
 * connection to this device before. Nobody new is let in, and nothing is sent
 * in it from here. It stays joined for two weeks after the move, and after
 * that only its record and history stay.
 */
const MAX_MOVES = 32;
const MAX_MOVE_FUTURE_MS = 5 * 60_000;
// Moves taken along one room's line in any hour, counting the ones taken
// already. A creator, or somebody wrongly taken for one, could otherwise send
// a long line of them on every connection, and this device made a room for
// each. The rest are taken when the hour allows: they come again with the line.
const MAX_MOVES_PER_HOUR = 10;
const MOVE_LIMIT_WINDOW_MS = 60 * 60_000;
const MOVED_ROOM_KEPT_MS = 14 * 24 * 60 * 60_000;
// A direct chat this person left stays joined this long, out of sight and
// taking nothing, so the other person's devices that come online later hear
// that they left. Without it the other side went on writing into a chat
// nobody read. Mobile keeps the same in its service.mjs.
const FAREWELL_KEPT_MS = 14 * 24 * 60 * 60_000;
const MAX_FAREWELLS = 100;
const movedRoomTimers = new Map();

// Where a room's people are now: the end of its moves, and for a direct chat
// shown in another with the same person, that one (see mergeDirectChats).
function finalRoomKey(roomKey) {
  let key = roomKey;
  for (let i = 0; i < MAX_MOVES; i++) {
    const next = savedData.rooms?.[key]?.movedTo?.to;
    if (!next || !savedData.rooms[next]) break;
    key = next;
  }
  const merged = savedData.rooms?.[key]?.mergedInto;
  return merged && savedData.rooms[merged] ? merged : key;
}

// The moves from a room to where its people are now, oldest first.
function movesFrom(roomKey) {
  const moves = [];
  let key = roomKey;
  for (let i = 0; i < MAX_MOVES; i++) {
    const hop = normalizeMove(savedData.rooms?.[key]?.movedTo);
    if (!hop) break;
    moves.push(hop);
    key = hop.to;
  }
  return moves;
}

// The rooms a room moved from, oldest first, whose history is its own.
function roomsBefore(roomKey) {
  const before = [];
  let key = savedData.rooms?.[roomKey]?.movedFrom;
  for (let i = 0; i < MAX_MOVES && key && savedData.rooms[key]; i++) {
    before.unshift(key);
    key = savedData.rooms[key].movedFrom;
  }
  return before;
}

// The moves along a room's line made in the last hour, by when each says it
// was made: the ones taken here already, which the rooms before it hold.
function movesInLastHour(roomKey, now = Date.now()) {
  let count = 0;
  for (const key of roomsBefore(roomKey)) {
    if (savedData.rooms[key]?.movedTo?.at > now - MOVE_LIMIT_WINDOW_MS) count += 1;
  }
  return count;
}

// Whether a room moved over two weeks ago.
function movedLongAgo(room, now = Date.now()) {
  const at = room?.movedTo?.at;
  return Number.isSafeInteger(at) && now - at >= MOVED_ROOM_KEPT_MS;
}

// A room that moved is left two weeks after the move, as at start. A timer
// can go off a moment before the clock says two weeks, and it is set again
// for what is left: dropped there, the room stayed joined until a restart.
function keepMovedRoomFor(roomKey) {
  const at = savedData.rooms[roomKey]?.movedTo?.at;
  if (!Number.isSafeInteger(at) || movedRoomTimers.has(roomKey)) return;
  const timer = setTimeout(() => {
    movedRoomTimers.delete(roomKey);
    const room = savedData.rooms[roomKey];
    if (room && !movedLongAgo(room)) keepMovedRoomFor(roomKey);
    else leaveMovedRoom(roomKey);
  }, Math.max(0, at + MOVED_ROOM_KEPT_MS - Date.now()));
  timer.unref?.();
  movedRoomTimers.set(roomKey, timer);
}

// Two weeks after a room moved, anyone who missed the move has had their time
// to come back and hear where it went. Its topic is left, so nobody finds this
// device under it any more, and its record and history stay.
function leaveMovedRoom(roomKey) {
  const room = savedData.rooms[roomKey];
  if (!room || !movedLongAgo(room) || !joinedRooms.has(roomKey)) return;
  joinedRooms.delete(roomKey);
  for (const [discoveryKey, mappedRoomKey] of discoveryKeys) {
    if (mappedRoomKey === roomKey) discoveryKeys.delete(discoveryKey);
  }
  for (const peer of peers) peer.rooms = peer.rooms.filter((key) => key !== roomKey);
  Promise.resolve(chatSdk?.leave?.(deriveTopic(roomKey)))
    .catch((error) => console.warn(`[chat] Leave moved room ${roomKey.slice(0, 8)}: ${error.message}`));
}

// Somebody who proved a room on a connection to this device, by key, with when
// it first saw them. Only that: a message or reaction can be signed with any
// key, so a key noted from one was a way for somebody about to be removed to
// have a spare key handed the room's next key.
function noteKnown(roomKey, key) {
  const room = savedData.rooms?.[roomKey];
  if (!room || room.isDM || room.movedTo || !key) return;
  if (!room.knownKeys) room.knownKeys = {};
  if (noteKnownKey(room.knownKeys, key)) debouncePersist();
}

// Whether removing somebody moves this room: a room of people made here, not
// a direct message, and not one whose creator key ships with the app, since
// its key ships with the app too.
function movesOnRemoval(roomKey) {
  const room = savedData.rooms?.[roomKey];
  return !!room && !room.isDM && !room.movedTo && !PINNED_CREATOR_KEYS[roomKey] &&
    !!signingKeys && !!localKey && isRoomCreator(roomKey);
}

// Whether a moved room opens to this peer: somebody who proved it on a
// connection to this device before it moved, or another of this person's own
// devices, and not removed. Anyone else, the person removed under a new key
// included, gets nothing.
function movedRoomWelcomes(roomKey, peer) {
  const room = savedData.rooms?.[roomKey];
  const hop = normalizeMove(room?.movedTo);
  if (!hop || !peer) return false;
  const final = finalRoomKey(roomKey);
  if (isPeerRemovedFromRoom(roomKey, peer) || isPeerRemovedFromRoom(final, peer)) return false;
  return peer.sibling === true || knownBefore(room.knownKeys, peer.fullId, hop.at);
}

// Where a room went, to somebody in it who takes moves.
function sendMoves(conn, roomKey) {
  const peer = peerForConnection(conn) || pendingPeers.get(conn);
  const moves = movesFrom(roomKey);
  if (!peer?.moves || !moves.length) return;
  try { writeToConnection(conn, JSON.stringify({ type: "room-moved", roomKey, moves }) + "\n"); } catch {}
}

// A move on to everyone else in the old room who proved it here before it
// moved. Anyone else is let out of the old room on this side.
function passMovesOn(roomKey, exceptConn = null) {
  for (const peer of peers) {
    if (peer.conn === exceptConn || peer.conn.destroyed || !peerSharesRoom(peer, roomKey)) continue;
    if (movedRoomWelcomes(roomKey, peer)) sendMoves(peer.conn, roomKey);
    else peer.rooms = peer.rooms.filter((key) => key !== roomKey);
  }
}

// The new room in place of the old one: everything this device knew of the old
// one, and the chain the move brought. A record only: whoever takes a line of
// moves joins the room it ends in (enterMovedRoom). False when there was
// nothing to do.
function adoptMove(fromKey, hop) {
  const from = savedData.rooms[fromKey];
  if (!from || from.movedTo) return false;
  from.movedTo = hop;
  const existing = savedData.rooms[hop.to];
  if (existing) {
    // Here already, from another of this person's devices.
    if (!existing.movedFrom) existing.movedFrom = fromKey;
  } else {
    const joinedAt = from.joinedAt || from.createdAt || Date.now();
    const creatorKey = resolveCreatorKey(fromKey, from.creatorKey);
    const members = {};
    for (const [id, member] of Object.entries(from.members || {})) {
      // Members already, so the new room does not greet them again.
      members[id] = { ...member, joinedAt: member?.joinedAt || joinedAt };
    }
    savedData.rooms[hop.to] = {
      roomKey: hop.to,
      isHost: from.isHost === true,
      name: from.name, bio: from.bio || "", link: from.link || "", avatar: from.avatar || null,
      createdAt: from.createdAt || Date.now(),
      joinedAt,
      createdBy: from.createdBy || "", createdByName: from.createdByName || "",
      creatorKey,
      creatorProof: hop.proof,
      chain: hop.chain,
      movedFrom: fromKey,
      isPinned: !!from.isPinned, isMuted: !!from.isMuted,
      unreadCount: from.unreadCount || 0, unreadMentions: from.unreadMentions || 0,
      lastReadTs: from.lastReadTs || 0,
      readUpTo: readTime(from.readUpTo),
      newestAt: readTime(from.newestAt),
      lastMessage: from.lastMessage || null,
      members,
      moderation: from.moderation ? { ...from.moderation } : { ...DEFAULT_ROOM_MODERATION },
      bans: normalizeRoomBans(from.bans),
      bansSigned: { v: normalizeSignedRemovals(from.bansSigned).v, sig: "" },
      // Whoever was seen in the old room counts in the new one, so a later
      // move reaches them too.
      knownKeys: { ...(from.knownKeys || {}) },
    };
    // Our own join is not news in a room we were already in.
    trackId(`${wireTopic(hop.to)}-${localId}-join-${joinedAt}`);
  }
  from.unreadCount = 0;
  from.unreadMentions = 0;
  if (activeRoom === fromKey) activeRoom = hop.to;
  return true;
}

// The room a line of moves ends in, joined, with a line in it saying why, and
// the page sent on to it. The rooms on the way stay records, which history and
// finalRoomKey find their way through: no topic, no feed and no line of their
// own. Following a long line used to join every room in it.
function enterMovedRoom(fromKey, toKey, at) {
  persistData();
  appendToFeedWhenOpen(toKey, {
    id: `moved-${wireTopic(toKey)}`,
    type: "system",
    moderationNotice: true,
    text: "This room has a new key, so people removed from it cannot follow. Invites from before no longer work.",
    ts: at,
  });
  if (chatSdk) {
    joinRoom(chatSdk, toKey)
      .then(() => {
        announceRoomJoin(toKey);
        emitRoomUpdate(toKey);
      })
      .catch((error) => console.error(`[chat] Join moved room ${toKey.slice(0, 8)}: ${error.message}`));
  }
  broadcastGlobal("room-moved", { from: fromKey, to: toKey });
  emitRoomUpdate(toKey);
}

// Written once the room's feed is open, which for a room just moved to is a
// moment after it is made.
function appendToFeedWhenOpen(roomKey, entry) {
  if (!trackId(entry.id)) return;
  // Not kept, so it is taken when somebody passes it on again.
  const forget = () => { seenIds.delete(entry.id); };
  const write = () => appendToFeed(roomKey, entry).catch(forget);
  if (roomFeeds[roomKey]) return write();
  if (!chatSdk) return forget();
  openFeed(chatSdk, roomKey).then(write).catch(forget);
}

// Moves somebody in a room passed on: each checked against the creator key of
// the room it leaves, and taken, until one does not check out or the hour has
// had its share. Only the room the line ends in is joined, and the line goes on
// from every room that moved here now.
function takeMoves(roomKey, moves, conn) {
  const now = Date.now();
  const moved = [];
  const made = [];
  let key = roomKey;
  let at = 0;
  let recent = -1;
  for (const raw of moves.slice(0, MAX_MOVES)) {
    const room = savedData.rooms[key];
    const hop = normalizeMove(raw);
    if (!room || room.isDM || !hop) break;
    if (room.movedTo) {
      if (room.movedTo.to !== hop.to) break;
      key = hop.to;
      continue;
    }
    const creatorKey = resolveCreatorKey(key, room.creatorKey);
    if (!creatorKey || hop.at > now + MAX_MOVE_FUTURE_MS) break;
    if (!checkMove({ fromTopic: wireTopic(key), creatorKey, move: hop, topicOf: wireTopic })) break;
    // Removed here: not ours to follow, whoever passed it on.
    if (isRemovedFromRoom(key)) break;
    // The hour's share, unless this device made the room.
    if (creatorKey !== localKey) {
      if (recent < 0) recent = movesInLastHour(key, now);
      if (recent >= MAX_MOVES_PER_HOUR) break;
      if (hop.at > now - MOVE_LIMIT_WINDOW_MS) recent += 1;
    }
    const isNew = !savedData.rooms[hop.to];
    if (!adoptMove(key, hop)) break;
    moved.push(key);
    if (isNew) made.push(hop.to);
    key = hop.to;
    at = hop.at;
  }
  if (!moved.length) return;
  // The rooms on the way, made just now, are records and nothing more, at
  // start too.
  for (const passed of made) {
    if (passed !== key) savedData.rooms[passed].passedThrough = true;
  }
  for (const from of moved) {
    if (joinedRooms.has(from)) keepMovedRoomFor(from);
  }
  enterMovedRoom(moved[0], key, at);
  for (const from of moved) passMovesOn(from, conn);
}

// The creator's side of a removal: the room moves to a new key, made from this
// device's, and everyone still in it is told.
function moveRoom(roomKey) {
  if (!movesOnRemoval(roomKey)) return "";
  const { roomKey: next, creatorProof } = makeCreatorRoomKey(localKey);
  const hop = signMove({
    fromTopic: wireTopic(roomKey),
    topicOf: wireTopic,
    to: next,
    proof: creatorProof,
    chain: newKeyChain(),
    at: Date.now(),
    keyPair: signingKeys,
  });
  if (!hop || !adoptMove(roomKey, hop)) return "";
  // Signed again for the new room: a signature names the room it was made for.
  signDetails(next);
  keepMovedRoomFor(roomKey);
  enterMovedRoom(roomKey, next, hop.at);
  passMovesOn(roomKey);
  return next;
}

// A room's current key, for somebody now in it on this connection. Never an
// earlier hour's: whoever joins reads from now on, not what came before.
function sendRoomChain(conn, roomKey) {
  const chain = roomChainFor(roomKey);
  if (!chain || connectionRemovedFrom(conn, roomKey)) return;
  const gift = currentKeyGift(chain);
  if (!gift) return;
  try {
    writeToConnection(conn, JSON.stringify({ type: "room-chain", roomKey, ...gift }) + "\n");
  } catch {}
}

function broadcastRoomChain(roomKey, exceptConn = null) {
  for (const peer of peers) {
    if (peer.conn === exceptConn || peer.conn.destroyed || !peerSharesRoom(peer, roomKey)) continue;
    sendRoomChain(peer.conn, roomKey);
  }
}

function sendRoomBans(conn, roomKey) {
  const room = savedData.rooms?.[roomKey];
  if (!room) return;
  const signed = signedRemovalsFor(roomKey);
  // Unsigned, a list only counts from the creator, so only the creator sends
  // one. Signed, anyone in the room passes it on. An older build checks the
  // connection either way, and drops it from anyone else.
  if (!signed && !isRoomCreator(roomKey)) return;
  try {
    writeToConnection(conn, JSON.stringify({
      type: "room-bans",
      roomKey,
      bans: normalizeRoomBans(room.bans),
      ...(signed ? { signed } : {}),
    }) + "\n");
  } catch {}
}

// Everyone in the room this device is connected to, but whoever it came from.
function broadcastRoomBans(roomKey, exceptConn = null) {
  for (const peer of peers) {
    if (peer.conn === exceptConn || peer.conn.destroyed || !peerSharesRoom(peer, roomKey)) continue;
    sendRoomBans(peer.conn, roomKey);
  }
}

// A new list for a room, from its creator one way or another. It replaces the
// list here outright: the creator is the record.
function applyRoomBans(roomKey, bans) {
  const room = savedData.rooms[roomKey];
  const before = new Set(normalizeRoomBans(room.bans).map((ban) => ban.id));
  room.bans = normalizeRoomBans(bans);
  // Only a removal made since this device joined is news here. A newcomer
  // gets the whole list the first time it hears it, and turning it into
  // notices greeted every new member with the names of everyone ever removed.
  // While the join is still under way there is no join time yet, and nothing
  // before now counts.
  const since = room.joinedAt || Date.now();
  for (const ban of room.bans) {
    if (!before.has(ban.id) && ban.at > since) appendRemovalNotice(roomKey, ban.id, ban.name, ban.at);
  }
  // Anyone the creator let back in stops being filtered out.
  for (const id of Object.keys(room.members || {})) {
    if (isPeerBannedFromRoom(room.bans, { peerId: id })) delete room.members[id];
  }
}

/**
 * Whether the peer on this connection has been removed from one room.
 *
 * One connection carries every room two people share, so a removal stops that
 * room and leaves the rest alone. Destroying the connection instead took them
 * offline everywhere the two of you met, and it threw away the removal notice
 * still queued on it, so they never learned why. Nothing of that room is
 * relayed to them, nothing of theirs is read, and no history is sent, which is
 * what being out of a room means when there is no server to shut a door.
 */
function connectionRemovedFrom(conn, roomKey) {
  const peer = peerForConnection(conn) || pendingPeers.get(conn);
  return !!peer && isPeerRemovedFromRoom(roomKey, peer);
}

// Direct-message frames go to one key, never to a short id: whoever the
// conversation is bound to.
function relayToKey(key, payload) {
  if (!key) return;
  relayToMatchingPeers(payload, (peer) => peer.fullId === key);
}

// Whether a frame about a conversation came from the person it is with: the
// key it is bound to, or, before it is bound, the short id it was written for.
function dmFromThem(room, remoteId, fullId) {
  if (!room?.isDM || normPeerId(room.dmWith) !== normPeerId(remoteId)) return false;
  return !room.dmWithKey || room.dmWithKey === fullId;
}

function peerForConnection(conn) {
  return peers.find((peer) => peer.conn === conn);
}

function connectionSharesRoom(conn, roomKey) {
  // Pending peers count: a join can arrive before activation, and dropping it
  // would leave us without the join time history sync needs.
  return peerSharesRoom(peerForConnection(conn) || pendingPeers.get(conn), roomKey);
}

function broadcastGlobal(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const dead = [];
  for (let i = 0; i < globalSseClients.length; i++) {
    try { globalSseClients[i].write(frame); } catch { dead.push(i); }
  }
  for (let i = dead.length - 1; i >= 0; i--) globalSseClients.splice(dead[i], 1);
}

// This device, or another of this person's own, by the short id messages carry.
function isOwnSender(peerId) {
  const id = normPeerId(peerId);
  return !!id && (id === normPeerId(localId) || siblingIds.has(id.slice(0, 8)));
}

// This person's own messages, from any of their devices, by id: a reaction to
// one of them is news to them, a reaction to anybody else's is not.
const ownMessageIds = new Set();
function noteOwnMessage(entry) {
  if (entry?.type || !entry?.id || !isOwnSender(entry.sender)) return;
  ownMessageIds.add(entry.id);
  if (ownMessageIds.size > SEEN_CAP) ownMessageIds.delete(ownMessageIds.values().next().value);
}

function reactsToOwnMessage(entry) {
  return entry?.type === "reaction" && isReactionEmoji(entry.emoji) && !!entry.sender &&
    !isOwnSender(entry.sender) && !isPeerBlocked(entry.sender) && ownMessageIds.has(entry.msgId);
}

// A direct chat with another of this person's devices is a chat with
// themselves. It is stored under the other device's name, the one its request
// or answer came with, and every update used to put that name back. One with
// somebody who proved who they are is with them on all their devices, so it
// goes by their name without the device's label.
function shownRoomName(roomKey, room) {
  if (room.isDM && room.dmWith && siblingIds.has(normPeerId(room.dmWith).slice(0, 8))) return "You";
  if (room.isDM && room.dmPerson && room.name) return personName(room.name);
  return room.name || roomKey.slice(0, 8) + "...";
}

function roomUpdatePayload(roomKey) {
  const room = savedData.rooms[roomKey];
  if (!room) return null;
  return {
    roomKey,
    name: shownRoomName(roomKey, room),
    bio: room.bio || "",
    link: room.link || "",
    avatar: room.avatar || null,
    isDM: !!room.isDM,
    dmWith: room.dmWith || null,
    dmPerson: (room.isDM && room.dmPerson) || null,
    pendingAcceptance: !!room.pendingAcceptance,
    rejected: !!(room.isDM && room.rejected),
    blockedByPeer: !!room.blockedByPeer,
    rotates: !!roomChainFor(roomKey),
    createdBy: room.createdBy || "",
    createdByName: room.createdByName || "",
    isCreator: isRoomCreator(roomKey),
    removedByCreator: isRemovedFromRoom(roomKey),
    bans: normalizeRoomBans(room.bans),
    isPinned: !!room.isPinned,
    isMuted: !!room.isMuted,
    unreadCount: room.unreadCount || 0,
    unreadMentions: room.unreadMentions || 0,
    readUpTo: readTime(room.readUpTo),
    lastMessage: room.lastMessage || null,
    moderation: room.moderation || null,
  };
}

function emitRoomUpdate(roomKey) {
  // A room that moved shows as the room it went to.
  const payload = roomUpdatePayload(finalRoomKey(roomKey));
  if (payload) broadcastGlobal("room-update", payload);
}

async function appendToFeed(roomKey, entry) {
  const feed = await liveFeed(roomKey);
  if (!feed) throw new Error("Feed not initialized");
  noteOwnMessage(entry);
  await feed.append(entry);
}

function messageCacheKey(roomKey, msgId) {
  return `${roomKey}:${msgId}`;
}

function cacheDecryptedMessage(roomKey, msgId, plaintext) {
  if (!msgId || typeof plaintext !== "string") return;
  decryptedMessageCache.set(messageCacheKey(roomKey, msgId), plaintext);
}

function consumeCachedDecryptedMessage(roomKey, msgId) {
  if (!msgId) return null;
  const key = messageCacheKey(roomKey, msgId);
  if (!decryptedMessageCache.has(key)) return null;
  const plaintext = decryptedMessageCache.get(key);
  decryptedMessageCache.delete(key);
  return plaintext;
}

// A preview is untrusted peer data riding the encrypted payload, so the
// receiver filters it independently (README: "your node still filters their
// messages independently"). A flagged preview drops only the card; the message
// itself still lands.
export function dropFlaggedPreview(payload, roomModeration) {
  if (!payload?.preview) return payload;
  const previewText = [payload.preview.title, payload.preview.description].filter(Boolean).join(" ");
  if (!previewText) return payload;
  if (moderationCheckContent(previewText, roomModeration).flagged) {
    return { ...payload, preview: null };
  }
  return payload;
}

function feedEntryToMsg(entry, roomKey) {
  if (entry.type === "system") {
    const out = { id: entry.id, type: "system", text: entry.text, timestamp: entry.ts };
    if (entry.moderationNotice) out.moderationNotice = true;
    return out;
  }
  if (entry.type === "reaction") {
    return { id: entry.id, type: "reaction", msgId: entry.msgId, emoji: entry.emoji, sender: entry.sender, senderName: entry.sn || entry.sender, timestamp: entry.ts };
  }
  if (entry.ct && entry.iv && entry.tag) {
    const raw = consumeCachedDecryptedMessage(roomKey, entry.id) ?? decryptMsg(entry.ct, entry.iv, entry.tag, roomKey, entry.e);
    const payload = dropFlaggedPreview(
      decodeMessagePayload(raw),
      roomModerationFor(roomKey),
    );
    // In a room whose keys rotate, the reply and the file's details are inside
    // the body.
    const file = payload.fileName ? payload : entry;
    const out = {
      id: entry.id,
      sender: entry.sender,
      senderName: entry.sn || entry.sender,
      message: payload.text,
      ...(payload.fileKey && { fileKey: payload.fileKey }),
      timestamp: entry.ts,
      replyTo: cleanReply(payload.replyTo) || entry.replyTo || null,
    };
    if (payload.preview) out.preview = payload.preview;
    if (file.fileName) out.fileName = file.fileName;
    if (file.fileSize != null) out.fileSize = file.fileSize;
    if (file.fileEnc === true) out.fileEnc = true;
    if (entry.fwd === true) out.forwarded = true;
    return out;
  }
  return {
    id: entry.id || null,
    sender: entry.sender,
    senderName: entry.sn || entry.sender,
    message: entry.message,
    timestamp: entry.timestamp || entry.ts,
    replyTo: entry.replyTo || null,
  };
}

// When a peer joined the room, from their own join announcement. Null until it
// arrives, which is why an unknown peer gets no history here.
function peerJoinedAt(conn, rk) {
  const peer = peerForConnection(conn) || pendingPeers.get(conn);
  const at = peer && savedData.rooms[rk]?.members?.[peer.id]?.joinedAt;
  return Number.isFinite(at) ? at : null;
}

async function syncRoomHistoryTo(conn, rk) {
  if (!connectionSharesRoom(conn, rk)) return;
  if (connectionRemovedFrom(conn, rk)) return;
  const feed = await liveFeed(rk);
  if (!feed || !feed.length) return;
  // Sending history the receiver will discard costs every member bandwidth and
  // battery, multiplied by room size. The join announcement re-triggers this.
  const since = peerJoinedAt(conn, rk);
  if (since === null) return;
  const len = feed.length;
  for (let i = Math.max(0, len - MAX_SYNC_ENTRIES); i < len; i++) {
    try {
      if (conn.destroyed) return;
      if (!connectionSharesRoom(conn, rk)) return;
      const e = await feed.get(i);
      // Joins and leaves are what this device saw, and the receiver notes the
      // ones it sees. Passed on, every join in a room reached every desktop,
      // and went out again on every connection after.
      if (e?.type === "system") continue;
      if (Number.isFinite(e?.ts) && e.ts < since) continue;
      const syncType = e.type === "system" ? "sync-system" : e.type === "reaction" ? "sync-reaction" : "sync";
      const ok = writeToConnection(conn, JSON.stringify({ type: syncType, roomKey: rk, ...e }) + "\n");
      if (!ok) {
        const drained = await Promise.race([
          new Promise((r) => conn.once("drain", () => r(true))),
          new Promise((r) => setTimeout(() => r(false), 5000)),
        ]);
        if (!drained || conn.destroyed) return;
      }
    } catch {}
  }
}


// Who wrote a message or reaction, or "" when it does not count. Signed, it is
// its author's wherever it came from, once the signature checks out and the key
// is the one that id's connections proved. Unsigned, as an older build sends,
// it counts straight from its author's own connection and from nowhere else:
// somebody else's history used to name any author it liked, which is how a
// message could be faked.
function authorOf({ remoteId, fullId }, msg, via, signed) {
  if (signed === false) return "";
  if (signed) {
    if (via === "live" && signed.author !== fullId) return "";
    if (authorKeyConflicts(signed.authorId, signed.author)) return "";
    if (via !== "live" && isAuthorRemoved(msg.roomKey, signed.authorId, signed.author)) return "";
    if (via !== "live" && moderationIsKicked(signed.authorId, msg.roomKey)) return "";
    return signed.authorId;
  }
  if (via === "pass") return "";
  if (via === "sync" && msg.sender !== remoteId) return "";
  return remoteId;
}

// History and passed-on messages from before this device joined are not its to
// read, and passed-on ones are for what is being said now.
function arrivesInTime(room, via, ts) {
  if (via === "live") return true;
  if (room && !room.isHost && room.joinedAt && ts < room.joinedAt) return false;
  return via !== "pass" || ts >= Date.now() - MAX_PASSED_MESSAGE_AGE_MS;
}

function cleanReply(value) {
  if (!value || typeof value !== "object") return null;
  const id = clamp(value.id, 64);
  const sender = clamp(value.sender, MAX_SENDER_LEN);
  const text = clamp(value.text, 200);
  if (!id || !sender || !text) return null;
  return { id, sender, sn: clamp(value.sn, 50) || sender, text };
}

async function receiveReaction(source, msg, via) {
  const roomKey = msg.roomKey;
  if (!msg.id || !await liveFeed(roomKey)) return;
  const signed = readSignedReaction(msg, wireTopic(roomKey));
  const authorId = authorOf(source, msg, via, signed);
  if (!authorId) return;
  const header = signed ? signed.header : msg;
  if (!header.msgId || !isReactionValue(header.emoji)) return;
  const ts = Number.isSafeInteger(header.ts) ? header.ts : Date.now();
  if (!arrivesInTime(savedData.rooms[roomKey], via, ts)) return;
  if (!trackId(msg.id)) return;
  if (via === "pass" && !consumeAuthorRate(roomKey, authorId)) return;
  const entry = {
    type: "reaction", id: msg.id, msgId: clamp(header.msgId, 64),
    emoji: header.emoji, sender: authorId,
    sn: clamp(header.sn, 50) || authorId, ts,
    ...(signed && { ak: msg.ak, h: msg.h, as: msg.as }),
  };
  await appendToFeed(roomKey, entry);
  if (signed && via !== "sync") passOn(roomKey, entry, source.conn);
}

async function receiveChatMessage(source, msg, via) {
  const roomKey = msg.roomKey;
  if (!msg.id || !await liveFeed(roomKey)) return;
  const room = savedData.rooms[roomKey];
  const signed = readSignedMessage(msg, wireTopic(roomKey));
  const authorId = authorOf(source, msg, via, signed);
  if (!authorId) return;
  const header = signed ? signed.header : msg;
  const ts = Number.isSafeInteger(header.ts) ? header.ts : Date.now();
  if (!arrivesInTime(room, via, ts)) return;
  if (!trackId(msg.id)) return;
  // A copy that comes again from another neighbour stops above, so this counts
  // each message once.
  if (via === "pass" && !consumeAuthorRate(roomKey, authorId)) return;

  const decrypted = decryptIncomingChat(msg, via === "sync" ? "synced message" : via === "pass" ? "passed-on message" : "peer message");
  if (!decrypted.ok) return;
  const roomMod = roomModerationFor(roomKey);
  const payload = dropFlaggedPreview(decodeMessagePayload(decrypted.plaintext), roomMod);
  const sn = clamp(header.sn, 50) || (via === "live" ? savedData.peerProfiles[source.remoteId]?.username : "") || authorId;
  // A file's name shows in the chat list and in search as well as on the file,
  // so in a group it goes through the room's filters as the words do. A direct
  // message skips them.
  const sentName = typeof payload.fileName === "string" && payload.fileName ? payload.fileName : header.fileName;
  const fileName = !room?.isDM && typeof sentName === "string" ? sentName : "";
  if (via === "sync") {
    let check = moderationCheckContent(payload.text, roomMod);
    if (!check.flagged && fileName) check = moderationCheckContent(fileName, roomMod);
    if (check.flagged) {
      appendModerationNotice(roomKey, msg.id, sn, { action: "warn", reason: check.reason }, ts);
      return;
    }
  } else {
    try {
      let modResult = moderationCheck(authorId, roomKey, payload.text, undefined, { roomModeration: roomMod });
      // Counted against the spam limit once, with the words.
      if (modResult.allowed && fileName) {
        modResult = moderationCheck(authorId, roomKey, fileName, undefined, { roomModeration: roomMod, checkSpam: false });
      }
      if (!modResult.allowed) {
        appendModerationNotice(roomKey, msg.id, sn, modResult, ts);
        return;
      }
    } catch (modErr) {
      console.warn("[chat] Moderation check error:", modErr.message);
      // On error, allow the message through rather than silently dropping
    }
  }
  // What the room shows: the text, a preview its filters let through, and in a
  // room whose keys rotate the reply and file details from inside the body.
  cacheDecryptedMessage(roomKey, msg.id, encodeMessagePayload(payload.text, payload.preview, payload.fileKey, payload));
  const replyTo = cleanReply(header.replyTo);
  const entry = {
    id: msg.id, sender: authorId, sn,
    ct: msg.ct, iv: msg.iv, tag: msg.tag, ts,
    ...(Number.isSafeInteger(msg.e) && { e: msg.e }),
    ...(replyTo && { replyTo }),
    ...(header.fileName && { fileName: clamp(header.fileName, MAX_FILE_NAME_LEN) }),
    ...(header.fileName && header.fileSize != null && { fileSize: header.fileSize }),
    ...(header.fileName && header.fileEnc === true && { fileEnc: true }),
    ...(header.fwd === true && { fwd: true }),
    // Kept as it came, so it can go on and still check out.
    ...(signed && { ak: msg.ak, h: msg.h, as: msg.as }),
  };
  await appendToFeed(roomKey, entry);
  directChatBack(roomKey, authorId, ts);

  if (via === "live" && room) {
    if (!room.members) room.members = {};
    room.members[source.remoteId] = {
      username: msg.sn || savedData.peerProfiles[source.remoteId]?.username || source.remoteId,
      joinedAt: room.members[source.remoteId]?.joinedAt || Date.now(),
    };
    debouncePersist();
  }
  if (signed && via !== "sync") passOn(roomKey, entry, source.conn);
}

// A signed message or reaction, sent on once to everyone else here who passes
// messages on, but not back where it came from or to its author. A copy a
// neighbour already has stops at its first check, so a message crosses the room
// in a few steps. It goes in a wrapper an older build drops, and only to peers
// whose handshake said they take it.
//
// Ids first: to a peer whose handshake said it takes them (have: true), only the
// message's id goes, in a batch, and the peer asks for the message itself if it
// does not have it yet (want), from whichever neighbour told it first. Sending
// the whole message on every connection meant a device took in a copy from
// each of its connections, about a hundred in a big room. Now it takes the
// message once, and an id from the rest. An older build gets the whole message
// as before.
function passOn(roomKey, entry, fromConn) {
  if (!entry?.as) return;
  rememberPass(roomKey, entry);
  const frame = JSON.stringify({ type: "pass", roomKey, m: entry }) + "\n";
  for (const peer of peers) {
    if (peer.conn === fromConn || peer.conn.destroyed || !peer.passes || !peerSharesRoom(peer, roomKey)) continue;
    if (peer.fullId === entry.ak || isPeerRemovedFromRoom(roomKey, peer)) continue;
    if (peer.haves) {
      if (!peer.heardIds?.has(entry.id)) announceId(peer, roomKey, entry.id);
      continue;
    }
    try { writeToConnection(peer.conn, frame); } catch {}
  }
}

// Kept for ten minutes, as long as a message is passed on at all, for anyone
// who asks for it by id.
function rememberPass(roomKey, entry) {
  const now = Date.now();
  recentPasses.delete(entry.id);
  recentPasses.set(entry.id, { roomKey, entry, at: now });
  for (const [id, kept] of recentPasses) {
    if (recentPasses.size <= MAX_REMEMBERED_PASSES && now - kept.at < MAX_PASSED_MESSAGE_AGE_MS) break;
    recentPasses.delete(id);
  }
}

function announceId(peer, roomKey, id) {
  if (!peer.haveQueue) peer.haveQueue = new Map();
  const ids = peer.haveQueue.get(roomKey) || [];
  ids.push(id);
  peer.haveQueue.set(roomKey, ids);
  if (peer.haveTimer) return;
  peer.haveTimer = setTimeout(() => {
    peer.haveTimer = null;
    const queue = peer.haveQueue;
    peer.haveQueue = new Map();
    if (peer.conn.destroyed) return;
    for (const [rk, list] of queue) {
      for (let i = 0; i < list.length; i += MAX_IDS_PER_FRAME) {
        try { writeToConnection(peer.conn, JSON.stringify({ type: "have", roomKey: rk, ids: list.slice(i, i + MAX_IDS_PER_FRAME) }) + "\n"); } catch {}
      }
    }
  }, HAVE_BATCH_MS);
  peer.haveTimer.unref?.();
}

// A budget of ids per connection a minute, for what neighbours say they have
// and what they ask for.
function consumeIdRate(peer, field, count, max) {
  const now = Date.now();
  if (!peer[field] || now >= peer[field].resetsAt) peer[field] = { count: 0, resetsAt: now + RATE_WINDOW_MS };
  if (peer[field].count + count > max) return false;
  peer[field].count += count;
  return true;
}

const isMessageId = (id) => typeof id === "string" && id.length > 0 && id.length <= 128;

// Ids a neighbour has: anything new is asked for, from the first one to say
// so, and the rest are kept as the next to ask.
function takeHaves(peer, roomKey, ids) {
  const list = ids.filter(isMessageId).slice(0, MAX_IDS_PER_FRAME);
  if (!list.length || !consumeIdRate(peer, "haveRate", list.length, MAX_HAVE_IDS_PER_WINDOW)) return;
  if (!peer.heardIds) peer.heardIds = new Set();
  const ask = [];
  const now = Date.now();
  for (const id of list) {
    peer.heardIds.add(id);
    if (peer.heardIds.size > MAX_IDS_HEARD_PER_PEER) peer.heardIds.delete(peer.heardIds.values().next().value);
    if (seenIds.has(id)) continue;
    const wanted = wantedIds.get(id);
    if (wanted) {
      if (!wanted.sources.includes(peer)) wanted.sources.push(peer);
      continue;
    }
    if (wantedIds.size >= MAX_WANTED) continue;
    // Past this connection's share or this room's, the id is not asked for,
    // and nothing anybody else told us is held up by it.
    if ((peer.wanting || 0) >= MAX_WANTED_PER_PEER || (wantedPerRoom.get(roomKey) || 0) >= MAX_WANTED_PER_ROOM) continue;
    wantedIds.set(id, { roomKey, sources: [peer], asked: 0, askedAt: now, since: now });
    peer.wanting = (peer.wanting || 0) + 1;
    wantedPerRoom.set(roomKey, (wantedPerRoom.get(roomKey) || 0) + 1);
    ask.push(id);
  }
  if (ask.length) sendWant(peer, roomKey, ask);
  if (wantedIds.size && !wantTimer) {
    wantTimer = setInterval(retryWants, 1000);
    wantTimer.unref?.();
  }
}

function sendWant(peer, roomKey, ids) {
  try { writeToConnection(peer.conn, JSON.stringify({ type: "want", roomKey, ids }) + "\n"); } catch {}
}

// An asked-for id off the list, and off the share of the connection that told
// us first and of its room.
function forgetWanted(id, wanted) {
  wantedIds.delete(id);
  const first = wanted.sources[0];
  if (first?.wanting > 0) first.wanting -= 1;
  const left = (wantedPerRoom.get(wanted.roomKey) || 0) - 1;
  if (left > 0) wantedPerRoom.set(wanted.roomKey, left);
  else wantedPerRoom.delete(wanted.roomKey);
}

// A message asked for that has not come: the next neighbour that has it is
// asked, until none is left or it has been too long.
function retryWants() {
  const now = Date.now();
  for (const [id, wanted] of wantedIds) {
    if (seenIds.has(id) || now - wanted.since > WANT_GIVE_UP_MS) {
      forgetWanted(id, wanted);
      continue;
    }
    if (now - wanted.askedAt < WANT_RETRY_MS) continue;
    let next = wanted.asked + 1;
    while (next < wanted.sources.length && (wanted.sources[next].conn.destroyed || !peerSharesRoom(wanted.sources[next], wanted.roomKey))) next += 1;
    if (next >= wanted.sources.length) {
      forgetWanted(id, wanted);
      continue;
    }
    wanted.asked = next;
    wanted.askedAt = now;
    sendWant(wanted.sources[next], wanted.roomKey, [id]);
  }
  if (!wantedIds.size && wantTimer) {
    clearInterval(wantTimer);
    wantTimer = null;
  }
}

// Messages a neighbour asked this device for, which it passed on lately.
function answerWants(peer, roomKey, ids) {
  const list = ids.filter(isMessageId).slice(0, MAX_IDS_PER_FRAME);
  if (!list.length || !consumeIdRate(peer, "wantRate", list.length, MAX_WANT_IDS_PER_WINDOW)) return;
  if (isPeerRemovedFromRoom(roomKey, peer)) return;
  for (const id of list) {
    const kept = recentPasses.get(id);
    if (!kept || kept.roomKey !== roomKey) continue;
    try { writeToConnection(peer.conn, JSON.stringify({ type: "pass", roomKey, m: kept.entry }) + "\n"); } catch {}
  }
}

// Room details, removal lists, moves and asks for room details: one budget a
// connection, the phone's. Past it they are dropped, and come again with the
// next connection or the next change.
function consumeControlRate(peer) {
  const now = Date.now();
  if (!peer.controlRate || now >= peer.controlRate.resetsAt) {
    peer.controlRate = { count: 1, resetsAt: now + RATE_WINDOW_MS };
    return true;
  }
  if (peer.controlRate.count >= MAX_CONTROL_FRAMES_PER_WINDOW) return false;
  peer.controlRate.count += 1;
  return true;
}

function consumePassRate(peer) {
  const now = Date.now();
  if (!peer.passRate || now >= peer.passRate.resetsAt) {
    peer.passRate = { count: 1, resetsAt: now + RATE_WINDOW_MS };
    return true;
  }
  if (peer.passRate.count >= MAX_PASSED_PER_WINDOW) return false;
  peer.passRate.count += 1;
  return true;
}

// Each person's limit, whichever connection their messages come through. A
// limit per connection would block a neighbour who passes on a busy room.
function consumeAuthorRate(roomKey, authorId) {
  const key = `${roomKey}:${authorId}`;
  const now = Date.now();
  const rate = authorRates.get(key);
  if (!rate || now >= rate.resetsAt) {
    authorRates.delete(key);
    authorRates.set(key, { count: 1, resetsAt: now + RATE_WINDOW_MS });
    if (authorRates.size > MAX_AUTHOR_RATES) authorRates.delete(authorRates.keys().next().value);
    return true;
  }
  if (rate.count >= MAX_AUTHOR_MESSAGES_PER_WINDOW) return false;
  rate.count += 1;
  return true;
}

function rememberProvenKey(id, key) {
  if (!id || !key) return;
  provenKeys.delete(id);
  provenKeys.set(id, key);
  if (provenKeys.size > MAX_PROVEN_KEYS) provenKeys.delete(provenKeys.keys().next().value);
}

// A short id is 32 bits, so a key can be ground to match somebody's. A
// signature from any key but the one that id's connections proved, or ours for
// our own id, is not theirs.
function authorKeyConflicts(authorId, authorKey) {
  if (authorId === localId) return authorKey !== localKey;
  const proven = provenKeys.get(authorId);
  if (proven && proven !== authorKey) return true;
  return peers.some((peer) => peer.id === authorId && peer.fullId && peer.fullId !== authorKey && !peer.conn.destroyed);
}

function isAuthorRemoved(roomKey, authorId, authorKey) {
  const bans = savedData.rooms?.[roomKey]?.bans;
  if (!bans?.length) return false;
  return isPeerBannedFromRoom(bans, { peerId: authorId, connectionKey: authorKey });
}

function decryptIncomingChat(msg, label) {
  if (!msg.ct || !msg.iv || !msg.tag) {
    console.warn(`[chat] Dropping ${label}: missing encrypted payload`);
    return { ok: false, plaintext: "" };
  }

  try {
    return { ok: true, plaintext: decryptMsg(msg.ct, msg.iv, msg.tag, msg.roomKey, msg.e) };
  } catch (err) {
    console.warn(`[chat] Dropping ${label}: decrypt failed (${err.message})`);
    return { ok: false, plaintext: "" };
  }
}

function moderationSystemText(peerName, modResult) {
  if (modResult.action === "kick") {
    return `\uD83D\uDEAB ${peerName} was auto-kicked (${modResult.reason})`;
  }
  if (modResult.action === "final-warn") {
    return `\uD83D\uDEA8 Final warning for ${peerName} (${modResult.reason})`;
  }
  return `\u26A0\uFE0F ${peerName}: message filtered (${modResult.reason})`;
}

function appendModerationNotice(roomKey, sourceId, peerName, modResult, ts) {
  const sysId = `mod-${sourceId || Date.now()}-${Math.random().toString(36).slice(2)}`;
  return appendToFeed(roomKey, {
    id: sysId,
    type: "system",
    moderationNotice: true,
    text: moderationSystemText(peerName, modResult),
    ts: ts || Date.now(),
  }).catch(() => {});
}

// Every room this device is in, by topic, each with a proof that it holds the
// key, made for this connection alone. The other side opens a room to us when
// the proof checks out, and nothing else does it: anyone watching the DHT knows
// the topics. Sent before anything about a room goes out on a connection, so a
// peer always has our proof ahead of our join.
const MAX_SHARED_TOPICS = 512;

function topicsFrameFor(conn) {
  const rooms = [];
  for (const [topic, roomKey] of discoveryKeys) {
    const proof = roomProof(roomKey, conn.handshakeHash, conn.publicKey);
    if (proof) rooms.push({ topic, proof });
    if (rooms.length === MAX_SHARED_TOPICS) break;
  }
  // pass: takes messages passed on. have: takes their ids first and asks for
  // what it lacks. move: takes a room's move to a new key. An older build
  // ignores all three and never gets any of them.
  // devices: shows one of this person's other devices that this is one too.
  // An older build ignores it.
  const devices = savedData.link ? devicesProof(savedData.link, conn.handshakeHash, conn.publicKey) : "";
  return JSON.stringify({ type: "topics", rooms, pass: true, have: true, move: true, ...(devices && { devices }) }) + "\n";
}

function shareTopics(conn) {
  try { writeToConnection(conn, topicsFrameFor(conn)); } catch {}
}

function sharePresence(conn) {
  const frame = { type: "presence", state: localIdle ? "idle" : "active" };
  try { writeToConnection(conn, JSON.stringify(frame) + "\n"); } catch {}
}

/**
 * Whether the person is away from PeerSky. Only peers in a room with us hear
 * it: anyone who knows one of our topics gets as far as a connection, and
 * whether we are at the computer is not theirs to know. An older build drops
 * the frame, since it names no room and carries no message.
 */
export function setPresenceIdle(idle) {
  const next = idle === true;
  if (next === localIdle) return;
  localIdle = next;
  // Away, the computer may sleep or PeerSky quit: what waits is written now.
  if (next && persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
    persistData();
  }
  for (const peer of peers) {
    if (peer.rooms.length && !peer.conn.destroyed) sharePresence(peer.conn);
  }
}

// A budget of its own, so a burst of room traffic on connecting cannot crowd
// out the one frame that says where someone is.
function takePresenceFrame(peer, now = Date.now()) {
  if (!peer.presenceRate || now >= peer.presenceRate.resetsAt) {
    peer.presenceRate = { count: 1, resetsAt: now + RATE_WINDOW_MS };
    return true;
  }
  if (peer.presenceRate.count >= MAX_PRESENCE_FRAMES_PER_WINDOW) return false;
  peer.presenceRate.count += 1;
  return true;
}

// The ones online that said they are away.
function idleOnlineIds(onlineIds) {
  return onlineIds.filter((id) => idlePeers.has(id));
}

// Everything about rooms a peer has just proved it is in: our profile, each
// room's details and removals, who is in it, our join, and what they missed.
function shareRoomsWith(conn, roomKeys) {
  if (!roomKeys.length) return;
  shareProfile(conn, roomKeys);
  // Room details before the removals, because they carry the creator key and a
  // removal is only believed from the connection whose key that is. Sent
  // first, the list arrived before there was anything to check it against and
  // was dropped, so somebody who left and rejoined found the room open again.
  for (const rk of roomKeys) {
    sendRoomMeta(conn, rk);
    // The current key ahead of the history, which it is needed to read.
    sendRoomChain(conn, rk);
    sendRoomBans(conn, rk);
  }
  shareMembers(conn, roomKeys);
  announceJoins(conn, roomKeys);
  (async () => {
    for (const rk of roomKeys) await syncRoomHistoryTo(conn, rk);
    if (!conn.destroyed) {
      try { writeToConnection(conn, JSON.stringify({ type: "sync-done" }) + "\n"); } catch {}
    }
  })().catch(() => {});
}

function shareProfile(conn, roomKeys = peerForConnection(conn)?.rooms || []) {
  if (!savedData.profile?.username) return;
  const sharedRooms = roomKeys.filter((rk) => connectionSharesRoom(conn, rk));
  // To someone in no room with us only when they proved they are another of
  // this person's devices (the topics frame), and the proof in it is what
  // makes them a sibling.
  const ownDevice = !!(peerForConnection(conn) || pendingPeers.get(conn))?.ownDevice;
  if (!sharedRooms.length && !ownDevice) return;
  // The proof lets the person's other devices take a new name from this one.
  // Anyone else just sees the name with its label.
  const proof = savedData.link ? makeProfileProof(savedData.link, savedData.profile, localKey) : null;
  try {
    writeToConnection(conn, JSON.stringify({
      type: "profile", peerId: localId,
      username: myName(),
      bio: savedData.profile.bio || "",
      avatar: savedData.profile.avatar || null,
      rooms: sharedRooms,
      ...(proof ? { device: savedData.device?.label || "", link: proof } : {}),
      // For anyone: which person this device is, so removing one of their
      // devices removes them all (lib/person-proof.js).
      ...(savedData.link ? { person: makePersonProof(savedData.link, localKey) } : {}),
    }) + "\n");
  } catch {}
}

function reshareProfile() {
  savedData.peerProfiles[localId] = {
    username: myName(),
    bio: savedData.profile?.bio || "",
    avatar: savedData.profile?.avatar || null,
    updatedAt: Date.now(),
  };
  for (const p of peers) {
    if (!p.conn.destroyed) shareProfile(p.conn, p.rooms);
  }
  broadcastGlobal("profile-update", {
    peerId: localId,
    username: myName(),
    bio: savedData.profile?.bio || "",
    avatar: savedData.profile?.avatar || null,
  });
}

// The label another of this person's devices goes by, so no new one is given
// it.
function rememberDeviceLabel(label) {
  const value = normalizeLabel(label);
  if (!value || (savedData.deviceLabels || []).includes(value)) return;
  savedData.deviceLabels = mergeLabels(savedData.deviceLabels, [value]);
  persistData();
}

// A profile from another of this person's devices: the labels it knows, and
// its name, bio and picture when they were set after ours.
function takeSiblingProfile(proof, avatar) {
  const labels = mergeLabels(savedData.link.labels, proof.labels);
  const labelsChanged = labels.join() !== mergeLabels(savedData.link.labels).join();
  if (labelsChanged) savedData.link = { ...savedData.link, labels };
  const ourAt = Number.isSafeInteger(savedData.profile?.at) ? savedData.profile.at : 0;
  const newer = proof.at > ourAt;
  if (newer) {
    savedData.profile = {
      ...savedData.profile,
      username: proof.name,
      bio: proof.bio,
      avatar: sanitizeAvatar(avatar),
      at: proof.at,
    };
  }
  if (!labelsChanged && !newer) return;
  persistData();
  if (newer) reshareProfile();
}

function sendRoomMeta(conn, rk) {
  if (!connectionSharesRoom(conn, rk)) return;
  const room = savedData.rooms[rk];
  if (!room || !roomFeeds[rk]) return;

  // Don't send if it's just a placeholder and we aren't the host
  const hasRealName = room.name && room.name !== rk.slice(0, 8) + "...";
  if (!hasRealName && !room.isHost) return;

  // Without the secret that made the room's key, a creator key counts only
  // from the creator's own connection, so only the creator sends one. With it,
  // anyone in the room can, and the other side checks it against the key.
  const creatorProof = creatorProofFor(rk);
  const details = roomDetailsFor(rk);
  try {
    writeToConnection(conn, JSON.stringify({
      type: "room-meta",
      roomKey: rk,
      name: room.name || "",
      bio: room.bio || "",
      link: room.link || "",
      avatar: room.avatar || null,
      // The creator's signed details, passed on exactly as they came. An older
      // build ignores them and reads the fields around them.
      ...(details && { details }),
      createdAt: Number.isSafeInteger(room.createdAt) ? room.createdAt : 0,
      createdBy: room.createdBy || (room.isHost ? localId : ""),
      creatorKey: room.isHost ? localKey : creatorProof ? resolveCreatorKey(rk, room.creatorKey) : "",
      ...(creatorProof && { creatorProof }),
      createdByName: room.createdByName || (room.isHost ? (myName() || localId) : ""),
      moderation: room.moderation || null,
    }) + "\n");
  } catch {}
}

// Room details to everyone else in the room, for the creator key this device
// just learned, so it goes on through the room.
function broadcastRoomMeta(roomKey, exceptConn = null) {
  for (const peer of peers) {
    if (peer.conn === exceptConn || peer.conn.destroyed || !peerSharesRoom(peer, roomKey)) continue;
    sendRoomMeta(peer.conn, roomKey);
  }
}

// Packed by size, not by count. One frame carrying every member's data-url
// picture passes the receive cap once roughly nine of them have one, and an
// oversized line is dropped whole, so the room quietly stops filling in.
function shareMembers(conn, roomKeys = peerForConnection(conn)?.rooms || []) {
  for (const rk of roomKeys) {
    const room = savedData.rooms[rk];
    if (!room || !room.members || !roomFeeds[rk]) continue;
    if (connectionRemovedFrom(conn, rk)) continue;

    let members = {};
    let bytes = 0;
    const flush = () => {
      if (Object.keys(members).length === 0) return;
      try {
        writeToConnection(conn, JSON.stringify({ type: "members-list", roomKey: rk, members }) + "\n");
      } catch {}
      members = {};
      bytes = 0;
    };

    const newestFirst = Object.entries(room.members)
      .filter(([peerId, m]) => peerId && m?.username)
      .sort(([, a], [, b]) => (Number.isFinite(b.joinedAt) ? b.joinedAt : 0) - (Number.isFinite(a.joinedAt) ? a.joinedAt : 0))
      .slice(0, MAX_SHARED_MEMBERS);
    for (const [peerId, m] of newestFirst) {
      if (!peerId || !m?.username) continue;
      let entry = {
        username: m.username,
        bio: m.bio || "",
        avatar: m.avatar || null,
        ...(Number.isFinite(m.joinedAt) ? { joinedAt: m.joinedAt } : {}),
      };
      let size = peerId.length + JSON.stringify(entry).length;
      if (size > MEMBERS_LIST_MAX_BYTES) {
        // One picture too big to travel on its own. Send the person without it
        // rather than dropping them from the room.
        entry = { ...entry, avatar: null };
        size = peerId.length + JSON.stringify(entry).length;
      }
      if (bytes + size > MEMBERS_LIST_MAX_BYTES) flush();
      members[peerId] = entry;
      bytes += size;
    }
    flush();
  }
}

// A peer reports when it joined; trust it for history scope only (a peer can
// always run a client that ignores this) but never accept a future timestamp.
function announcedJoinTs(ts) {
  const now = Date.now();
  return Number.isFinite(ts) && ts > 0 && ts <= now ? ts : now;
}

// Announcing before onboarding sets a name would publish the peer id as the
// display name, and peers write that into their feed permanently.
function announceRoomJoin(roomKey) {
  const uname = myName();
  const room = savedData.rooms[roomKey];
  if (!uname || !room) return;

  const joinTs = room.joinedAt || room.createdAt || Date.now();
  if (!room.joinedAt) { room.joinedAt = joinTs; debouncePersist(); }
  const joinId = `${wireTopic(roomKey)}-${localId}-join-${joinTs}`;
  // Ids used to start with the room key, which then went out with every join.
  // A join already noted under the old id is not noted twice.
  const notedBefore = seenIds.has(`${roomKey}-${localId}-join-${joinTs}`);
  if (roomFeeds[roomKey] && !notedBefore && trackId(joinId)) {
    appendToFeed(roomKey, { id: joinId, type: "system", text: `${uname} joined`, ts: joinTs }).catch(() => {});
  }
  relayToRoom(roomKey, JSON.stringify({
    type: "join", roomKey,
    peerId: localId,
    username: uname,
    bio: savedData.profile?.bio || "",
    avatar: savedData.profile?.avatar || null,
    id: joinId,
    ts: joinTs,
    ...joinTicket(roomKey),
  }) + "\n");
}

// In a direct chat, this person's ticket for it goes with each join to the
// other person's devices, chats from before tickets included. See dmTicket.
function joinTicket(roomKey, conn = null) {
  if (!savedData.rooms[roomKey]?.isDM || !savedData.link) return {};
  if (conn && siblingFor(conn)) return {};
  return { ticket: dmTicket(savedData.link, roomKey) };
}

function announceJoins(conn, roomKeys = peerForConnection(conn)?.rooms || []) {
  const uname = myName();
  if (!uname) return;
  for (const rk of roomKeys) {
    const room = savedData.rooms[rk];
    if (!room || !roomFeeds[rk]) continue;
    const joinTs = room.joinedAt || room.createdAt || Date.now();
    if (!room.joinedAt) { room.joinedAt = joinTs; debouncePersist(); }
    const joinId = `${wireTopic(rk)}-${localId}-join-${joinTs}`;
    try {
      writeToConnection(conn, JSON.stringify({
        type: "join", roomKey: rk,
        peerId: localId,
        username: uname,
        bio: savedData.profile?.bio || "",
        avatar: savedData.profile?.avatar || null,
        id: joinId,
        ts: joinTs,
        ...joinTicket(rk, conn),
      }) + "\n");
    } catch {}
  }
}

/**
 * Forget a room on this device: its topic, its feed, its readers and its
 * record. No leave announcement, because callers either send their own or are
 * dropping a room nobody else ever joined.
 */
async function dropRoomLocally(sdk, roomKey, { keepTopic = false } = {}) {
  // The record goes first and the topic after, so a caller that does not wait
  // still sees the room gone on the very next line.
  for (const stream of roomSseClients[roomKey] || []) { try { stream.end(); } catch {} }
  delete roomSseClients[roomKey];
  delete roomFeeds[roomKey];
  joinedRooms.delete(roomKey);
  if (!keepTopic) {
    for (const [discoveryKey, mappedRoomKey] of discoveryKeys) {
      if (mappedRoomKey === roomKey) discoveryKeys.delete(discoveryKey);
    }
  }
  delete savedData.rooms[roomKey];
  if (activeRoom === roomKey) {
    activeRoom = null;
    activePage = null;
  }
  markRoomLeft(roomKey);
  persistData();

  if (keepTopic) return;
  try {
    await sdk.leave(deriveTopic(roomKey));
  } catch (error) {
    console.warn(`[chat] Leave ${roomKey.slice(0, 8)}: ${error.message}`);
  }
}

// Leaving a room: everyone connected in it hears so, and the rooms it moved
// from go with it, as they were only kept for its history and for anyone who
// missed the move. Leaving a direct chat is this person leaving it, so the
// other person is told, now or when their devices come online, and this
// person's other devices leave it too. A chat with yourself is only this
// device's. Leaving a direct chat leaves the others with the same person that
// show inside it. Each one sends its own leave, as a chat on its own would.
async function leaveRoomEverywhere(sdk, roomKey) {
  const merged = mergedRooms(roomKey);
  await leaveOneRoom(sdk, roomKey);
  for (const key of merged) await leaveOneRoom(sdk, key);
  if (merged.length) mergeDirectChats();
}

async function leaveOneRoom(sdk, roomKey) {
  const room = savedData.rooms[roomKey];
  const farewell = !!(room?.isDM && room.dmWith && !isOwnSender(room.dmWith));
  const leaveTs = Date.now();
  const leave = {
    type: "leave", peerId: localId,
    username: myName() || localId, roomKey,
    id: `${wireTopic(roomKey)}-${localId}-left-${leaveTs}`, ts: leaveTs,
  };
  relayToRoom(roomKey, JSON.stringify(leave) + "\n");
  const before = roomsBefore(roomKey);
  await dropRoomLocally(sdk, roomKey, { keepTopic: farewell });
  if (farewell) keepFarewell(roomKey, { at: leaveTs, id: leave.id, username: leave.username });
  for (const key of before) await dropRoomLocally(sdk, key);
}

// The left chat's topic stays joined, its proof still going out, so each of
// the other person's devices that connects is sent the leave.
function keepFarewell(roomKey, leave) {
  savedData.farewells = { ...(savedData.farewells || {}), [roomKey]: leave };
  const entries = Object.entries(savedData.farewells);
  if (entries.length > MAX_FAREWELLS) endFarewell(entries.sort((a, b) => a[1].at - b[1].at)[0][0]);
  discoveryKeys.set(wireTopic(roomKey), roomKey);
  persistData();
}

function joinFarewells(sdk) {
  for (const roomKey of Object.keys(savedData.farewells || {})) {
    if (savedData.rooms[roomKey]) {
      delete savedData.farewells[roomKey];
      continue;
    }
    discoveryKeys.set(wireTopic(roomKey), roomKey);
    try { sdk.join(deriveTopic(roomKey), { client: true, server: true }); } catch {}
  }
}

function endOldFarewells(now = Date.now()) {
  for (const [roomKey, farewell] of Object.entries(savedData.farewells || {})) {
    if (now - farewell.at > FAREWELL_KEPT_MS) endFarewell(roomKey);
  }
}

function endFarewell(roomKey) {
  if (!savedData.farewells?.[roomKey]) return;
  delete savedData.farewells[roomKey];
  debouncePersist();
  if (savedData.rooms[roomKey]) return;
  discoveryKeys.delete(wireTopic(roomKey));
  for (const peer of peers) peer.rooms = peer.rooms.filter((key) => key !== roomKey);
  chatSdk?.leave(deriveTopic(roomKey)).catch(() => {});
}

// The leave again, to a device that proved it holds the chat's key: the other
// person's, or one of this person's that has not left it yet. Our own proof
// goes first, or the leave is dropped as coming from outside the chat.
function sendFarewells(conn, roomKeys) {
  if (!roomKeys.length) return;
  shareTopics(conn);
  for (const roomKey of roomKeys) {
    const farewell = savedData.farewells?.[roomKey];
    if (!farewell) continue;
    try {
      writeToConnection(conn, JSON.stringify({
        type: "leave", peerId: localId,
        username: farewell.username || myName() || localId, roomKey,
        id: farewell.id, ts: farewell.at,
      }) + "\n");
    } catch {}
  }
}

// Back in a direct chat they left: a join or a message after the leave.
function directChatBack(roomKey, peerId, at) {
  const room = savedData.rooms[roomKey];
  if (!room?.isDM || !room.leftByPeer || isOwnSender(peerId)) return;
  if (!(at > (room.leftAt || 0))) return;
  room.leftByPeer = false;
  delete room.leftAt;
  delete room.leftByName;
  room.backAt = at;
  debouncePersist();
  broadcastGlobal("dm-back", { roomKey });
  mergeDirectChats();
}

// Opens a request: the conversation is bound to the key the invite came from,
// joined here, offered to this person's other devices and answered.
async function acceptPendingDM(sdk, dmRoomKey) {
  const pending = savedData.pendingDMs?.[dmRoomKey];
  if (!pending) return false;
  const peerNorm = normPeerId(pending.fromId);
  // A request kept from before keys were recorded falls back to the only key
  // behind the short id.
  const fromKey = pending.fromKey || soleKeyFor(peers, peerNorm);
  const person = normalizeDeviceKey(pending.fromPerson) || (fromKey ? personOfDevice(peerNorm, fromKey) : "");
  const ticket = normalizeDeviceKey(pending.ticket);
  // A chat they already had going with this person, offered to this device:
  // joined as of when it began, so its history comes too.
  const since = offeredSince(pending.since);
  savedData.rooms[dmRoomKey] = {
    roomKey: dmRoomKey, isHost: false, isDM: true,
    dmWith: peerNorm,
    ...(fromKey && { dmWithKey: fromKey }),
    ...(person && person !== ownPersonKey() && { dmPerson: person }),
    ...(ticket && { partnerTicket: ticket }),
    name: pending.fromUsername, bio: pending.fromBio || "",
    avatar: pending.fromAvatar || null,
    createdAt: pending.receivedAt || Date.now(),
    ...(since && { joinedAt: since }),
    createdBy: peerNorm, createdByName: pending.fromUsername,
    isPinned: false, isMuted: false,
    unreadCount: 0, unreadMentions: 0,
    lastMessage: null, members: {},
    pendingAcceptance: false,
  };
  delete savedData.pendingDMs[dmRoomKey];
  clearRoomLeft(dmRoomKey);
  persistData();
  await joinRoom(sdk, dmRoomKey).catch(() => {});
  offerRoomToSiblings(dmRoomKey);
  relayToKey(fromKey, dmAcceptFrame(dmRoomKey));
  directChatsChanged();
  return true;
}

// When a chat offered to this device began, by the other side's word: a time
// in the past, or nothing. It only sets how far back the chat's own history
// comes, which anyone in it can send anyway.
function offeredSince(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= Date.now() ? value : 0;
}

// Another of this person's devices asked: there is nobody to ask, so the chat
// with themselves opens without a request.
function acceptSiblingDM(roomKey) {
  if (!chatSdk) return;
  acceptPendingDM(chatSdk, roomKey)
    .then((accepted) => { if (accepted) emitRoomUpdate(roomKey); })
    .catch((error) => console.error(`[chat] Chat with your other device ${roomKey.slice(0, 8)}: ${error.message}`));
}

/** The room this device already keeps for a conversation with one person. */
function findDirectRoomKey(peerId) {
  const wanted = normPeerId(peerId);
  if (!wanted) return "";
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    if (room.isDM && normPeerId(room.dmWith) === wanted) return rk;
  }
  return "";
}

// The person a device is, by what its own connection proved: for the key a
// link names, only a proof made for that key.
function personOfDevice(peerId, key = "") {
  if (!key) return personOf(peerId);
  const connected = peers.find((peer) => peer.fullId === key && !peer.conn.destroyed);
  if (connected) return connected.person || "";
  const saved = savedData.peerProfiles?.[normPeerId(peerId)];
  return saved?.fullKey === key ? saved.person || "" : "";
}

/**
 * The chat this person has with someone, found by who they proved they are on
 * any of their devices, or by the key a chat is bound to: shown as the chat it
 * is merged into, an open one before a request still waiting on them. Never a
 * chat with yourself, nor one they declined, blocked or left. Returns its key.
 */
function chatWithPersonKey(person, key = "") {
  const own = ownPersonKey();
  let found = null;
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    if (!room.isDM || room.movedTo || room.rejected || room.blockedByPeer || room.leftByPeer) continue;
    const same = (person && person !== own && room.dmPerson === person) ||
      (key && room.dmWithKey === key && !isOwnSender(room.dmWith));
    if (!same) continue;
    if (!found || (found.room.pendingAcceptance && !room.pendingAcceptance)) found = { rk, room };
  }
  return found ? finalRoomKey(found.rk) : "";
}

// How many direct chats this person has with someone, by who they proved they
// are.
function chatCountWith(person) {
  let count = 0;
  for (const room of Object.values(savedData.rooms)) if (room.isDM && room.dmPerson === person && !room.movedTo) count++;
  return count;
}

// Whether a frame about a direct chat came from the other person in it: the
// device it is bound to, or another of theirs, proven on its own connection to
// be the same person.
function fromPartner(room, conn, remoteId, fullId) {
  if (dmFromThem(room, remoteId, fullId)) return true;
  const entry = peerForConnection(conn) || pendingPeers.get(conn);
  return !!(room?.isDM && room.dmPerson && entry?.person === room.dmPerson && !entry.sibling);
}

// The other person's ticket for a chat, from one of their devices: kept,
// passed to this person's other devices with the chat, and handed back to the
// other person's devices that lack it.
function takePartnerTicket(room, ticket) {
  const value = normalizeDeviceKey(ticket);
  if (!room?.isDM || !value || room.partnerTicket === value) return;
  room.partnerTicket = value;
  debouncePersist();
  reachPersonDevices();
}

// Somebody who proved a direct chat's key on this connection, with the short
// id it was written for: the chat is bound to their key from now on. Only the
// two people in it hold the key, so nothing else could prove it.
function bindDirectChat(roomKey, entry) {
  const room = savedData.rooms[roomKey];
  if (!room?.isDM || room.dmWithKey || normPeerId(room.dmWith) !== entry.id || !entry.fullId) return;
  room.dmWithKey = entry.fullId;
  debouncePersist();
  learnChatPerson(entry);
}

// The person a device proved it is, for each direct chat bound to its key: the
// chats with their other devices show with it, and any of them can answer a
// request.
function learnChatPerson(entry) {
  const person = entry?.person;
  if (!person || !entry.fullId || person === ownPersonKey()) return;
  let changed = false;
  for (const room of Object.values(savedData.rooms)) {
    if (!room.isDM || room.dmWithKey !== entry.fullId || room.dmPerson === person) continue;
    room.dmPerson = person;
    changed = true;
  }
  if (!changed) return;
  debouncePersist();
  directChatsChanged();
}

// For chats kept before people were: the key and person each one's device
// proved, as recorded then (peerProfiles keeps a person with the key it was
// proved for).
function learnStoredChatPersons() {
  const own = ownPersonKey();
  for (const room of Object.values(savedData.rooms)) {
    if (!room.isDM || room.dmPerson || !room.dmWithKey) continue;
    const saved = savedData.peerProfiles?.[normPeerId(room.dmWith)];
    if (saved?.person && saved.fullKey === room.dmWithKey && saved.person !== own) room.dmPerson = saved.person;
  }
}

/**
 * Every direct chat with one person shown as one, worked out again from who
 * each is with, so running it again changes nothing. Two devices of a person
 * that each messaged someone, or a request sent to another of someone's
 * devices, made a second chat with the same person, empty on one side. Both
 * stay joined, and the history of each shows in one. See mergedDirectChats.
 */
function mergeDirectChats() {
  const own = ownPersonKey();
  const chats = [];
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    if (!room.isDM || !room.dmWith || room.movedTo) continue;
    if (isOwnSender(room.dmWith) || (own && room.dmPerson === own)) continue;
    chats.push({
      roomKey: rk,
      // A request still waiting, declined or blocked shows in an open chat
      // with the same person. See mergedDirectChats.
      accepted: !room.pendingAcceptance && !room.rejected && !room.blockedByPeer,
      asked: !!room.pendingAcceptance && !room.rejected && !room.blockedByPeer,
      active: !room.leftByPeer,
      ids: [room.dmWithKey && `key:${room.dmWithKey}`, room.dmPerson && `person:${room.dmPerson}`],
    });
  }
  const merged = mergedDirectChats(chats);
  const moved = [];
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    const into = merged.get(rk) || "";
    if ((room.mergedInto || "") === into) continue;
    if (!into) {
      delete room.mergedInto;
      moved.push([rk, rk]);
      continue;
    }
    room.mergedInto = into;
    // What was unread there is unread where it shows now.
    const shown = savedData.rooms[into];
    shown.unreadCount = (shown.unreadCount || 0) + (room.unreadCount || 0);
    shown.unreadMentions = (shown.unreadMentions || 0) + (room.unreadMentions || 0);
    room.unreadCount = 0;
    room.unreadMentions = 0;
    if (room.lastMessage && !(shown.lastMessage?.timestamp >= room.lastMessage.timestamp)) shown.lastMessage = room.lastMessage;
    if (activeRoom === rk) activeRoom = into;
    moved.push([rk, into]);
  }
  if (!moved.length) return false;
  debouncePersist();
  // A page showing one of them goes on in the chat it shows in.
  for (const [from, to] of moved) {
    if (from !== to) broadcastGlobal("room-moved", { from, to });
    emitRoomUpdate(to);
  }
  return true;
}

// The chats shown in this one: its history and its leaving take them in.
function mergedRooms(roomKey) {
  return Object.keys(savedData.rooms).filter((rk) => savedData.rooms[rk].mergedInto === roomKey);
}

// The room a message to a direct chat goes in: the one shown, unless none of
// the other person's devices online is in it and one is in another of their
// chats shown in it. An older PeerChat keeps those chats apart, and a device
// with one only would not hear the rest until their own devices met.
function liveDirectRoom(roomKey) {
  const merged = mergedRooms(roomKey);
  if (!merged.length) return roomKey;
  const chats = [roomKey, ...merged].map((rk) => savedData.rooms[rk]);
  const theirs = peers.filter((peer) => !peer.sibling && !peer.conn.destroyed && chats.some((room) =>
    (room.dmPerson && peer.person === room.dmPerson) || (room.dmWithKey && peer.fullId === room.dmWithKey)));
  if (!theirs.length || theirs.some((peer) => peerSharesRoom(peer, roomKey))) return roomKey;
  return merged.find((rk) => {
    const room = savedData.rooms[rk];
    return roomFeeds[rk] && !room.pendingAcceptance && !room.rejected && !room.blockedByPeer && !room.leftByPeer &&
      theirs.some((peer) => peerSharesRoom(peer, rk));
  }) || roomKey;
}

// The room a message shown in this chat is in, for a reaction to go where its
// message is: a device on an older PeerChat has the one it is in only. The
// chats shown in it are read newest first, side by side, as far back as a
// search reads, so a reaction to something recent is found straight away.
async function roomOfMessage(roomKey, msgId) {
  const merged = mergedRooms(roomKey);
  if (!merged.length) return roomKey;
  const logs = [roomKey, ...merged].filter((rk) => roomFeeds[rk]).map((rk) => [rk, roomFeeds[rk]]);
  const deepest = Math.min(SEARCH_SCAN_PER_ROOM, Math.max(0, ...logs.map(([, feed]) => feed.length)));
  for (let back = 1; back <= deepest; back++) {
    for (const [rk, feed] of logs) {
      if (feed.length < back) continue;
      try {
        if ((await feed.get(feed.length - back, { wait: false }))?.id === msgId) return rk;
      } catch {}
    }
  }
  return roomKey;
}

// Who a direct chat is with changed: chats with one person show as one,
// requests from someone this person already talks to open, and the other
// person's devices without a chat are reached.
function directChatsChanged() {
  mergeDirectChats();
  acceptRequestsFromChattedPersons();
  reachPersonDevices();
}

// Requests waiting here from somebody this person already has a chat with, or
// has asked for one, such as those an earlier PeerChat kept beside the chat:
// opened, as a new one is (the dm-invite frame).
function acceptRequestsFromChattedPersons() {
  if (!chatSdk) return;
  for (const [rk, pending] of Object.entries(savedData.pendingDMs || {})) {
    if (!pending || isOwnSender(pending.fromId)) continue;
    const person = normalizeDeviceKey(pending.fromPerson) || personOfDevice(pending.fromId, normalizeDeviceKey(pending.fromKey));
    if (!chatWithPersonKey(person, normalizeDeviceKey(pending.fromKey))) continue;
    if (person && chatCountWith(person) >= MAX_CHATS_PER_PERSON) continue;
    if (person && !pending.fromPerson) pending.fromPerson = person;
    openWithoutRequest(rk);
  }
}

// A request this person needs not answer: opened as if accepted.
function openWithoutRequest(roomKey) {
  if (!chatSdk) return;
  acceptPendingDM(chatSdk, roomKey)
    .then((accepted) => { if (accepted) emitRoomUpdate(roomKey); })
    .catch((error) => console.error(`[chat] Chat with someone you already talk to ${roomKey.slice(0, 8)}: ${error.message}`));
}

// The chat a ticket of this person's opened (the dm-invite frame): joined as of
// when it began, so its history comes too, bound to the device that handed it
// over, and shown with the person's other chats with them. A request this
// device had for it is done with.
async function openOfferedChat(entry, remoteId, fullId, msg) {
  if (!chatSdk) return;
  const dmRoomKey = msg.roomKey;
  const peerNorm = normPeerId(remoteId);
  const since = offeredSince(msg.createdAt) || Date.now();
  const person = entry?.person && entry.person !== ownPersonKey() ? entry.person : "";
  const ticket = normalizeDeviceKey(msg.ticket);
  const name = clamp(msg.fromUsername, MAX_NAME_LEN) || remoteId;
  savedData.rooms[dmRoomKey] = {
    roomKey: dmRoomKey, isHost: false, isDM: true,
    dmWith: peerNorm,
    dmWithKey: fullId,
    ...(person && { dmPerson: person }),
    ...(ticket && { partnerTicket: ticket }),
    name, bio: clamp(msg.fromBio, MAX_BIO_LEN) || "",
    avatar: sanitizeAvatar(msg.fromAvatar),
    createdAt: since,
    joinedAt: since,
    createdBy: peerNorm, createdByName: name,
    isPinned: false, isMuted: false,
    unreadCount: 0, unreadMentions: 0,
    lastMessage: null, members: {},
    pendingAcceptance: false,
  };
  if (savedData.pendingDMs?.[dmRoomKey]) delete savedData.pendingDMs[dmRoomKey];
  if (savedData.farewells?.[dmRoomKey]) delete savedData.farewells[dmRoomKey];
  persistData();
  await joinRoom(chatSdk, dmRoomKey).catch(() => {});
  offerRoomToSiblings(dmRoomKey);
  directChatsChanged();
  emitRoomUpdate(dmRoomKey);
}

// Asks a device of the other person into a chat: a request still waiting on
// them as it is, and a chat already open with this person's ticket when there
// is one, which opens it there with its history and no second request (the
// dm-invite frame).
function inviteToChat(entry, roomKey) {
  const room = savedData.rooms[roomKey];
  if (!room || !entry || entry.sibling || entry.conn.destroyed || peerSharesRoom(entry, roomKey)) return;
  const extra = room.pendingAcceptance ? {} : {
    open: true,
    createdAt: Math.min(room.joinedAt || room.createdAt || Date.now(), room.createdAt || Date.now()),
    ...(room.partnerTicket && { yourTicket: room.partnerTicket }),
  };
  try { writeToConnection(entry.conn, dmInviteFrame(roomKey, room, entry.id, extra)); } catch {}
}

// Once a device proves it is somebody this person has chats with: a request
// still waiting goes to it too, so any of their devices can answer, and a chat
// it lacks goes to it with their ticket, as one that began while it was away.
// Without their ticket nothing goes, or every device of theirs would get a
// request for every chat. Once a connection for each chat, and never again
// to a device that turned it down.
function reachPersonDevice(entry) {
  const person = entry?.person;
  if (!person || entry.sibling || entry.conn.destroyed || person === ownPersonKey()) return;
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    if (!room.isDM || room.dmPerson !== person || room.movedTo || room.rejected || room.blockedByPeer) continue;
    if (room.dmWithKey === entry.fullId || peerSharesRoom(entry, rk)) continue;
    if (Array.isArray(room.declinedBy) && room.declinedBy.includes(entry.fullId)) continue;
    if (room.pendingAcceptance ? room.mergedInto : (room.leftByPeer || !room.partnerTicket)) continue;
    if (entry.reachedChats?.has(rk)) continue;
    (entry.reachedChats ||= new Set()).add(rk);
    inviteToChat(entry, rk);
  }
}

function reachPersonDevices() {
  for (const peer of peers) reachPersonDevice(peer);
}

// A device of the other person's turned a chat down that they had taken: the
// chat offered to it, or a request an older PeerChat kept on it beside the
// chat. It is not offered that chat again. Kept with the chat, for as many
// devices as a person links.
function declineOffer(room, fullId) {
  const declined = Array.isArray(room.declinedBy) ? room.declinedBy : [];
  if (!fullId || declined.includes(fullId)) return;
  room.declinedBy = [...declined, fullId].slice(-MAX_SIBLINGS);
  debouncePersist();
}

// The device it is for, which may be another of the person's, and this
// person's ticket for the chat, which the other person's devices hand to this
// person's devices that lack it (see dmTicket).
function dmInviteFrame(roomKey, room, toId = room.dmWith, extra = {}) {
  const ticket = savedData.link ? dmTicket(savedData.link, roomKey) : "";
  return JSON.stringify({
    type: "dm-invite", roomKey,
    fromId: localId,
    fromUsername: myName() || localId,
    fromAvatar: savedData.profile?.avatar || null,
    fromBio: savedData.profile?.bio || "",
    toId,
    ...(ticket && { ticket }),
    ...extra,
  }) + "\n";
}

function dmAcceptFrame(roomKey) {
  const ticket = savedData.link ? dmTicket(savedData.link, roomKey) : "";
  return JSON.stringify({
    type: "dm-accept", roomKey,
    fromId: localId, fromUsername: myName() || localId,
    fromAvatar: savedData.profile?.avatar || null,
    fromBio: savedData.profile?.bio || "",
    ...(ticket && { ticket }),
  }) + "\n";
}

// An invite carries the conversation's key, so it goes to one key: the one the
// conversation is bound to, or before that the only key connected behind the
// short id it was written for, which it is then bound to.
function sendDMInvite(conn, roomKey, room, remoteId, fullId) {
  if (!room?.isDM || normPeerId(room.dmWith) !== normPeerId(remoteId)) return;
  const key = room.dmWithKey || soleKeyFor(peers, remoteId);
  if (!key || key !== fullId) return;
  if (!room.dmWithKey) {
    room.dmWithKey = key;
    debouncePersist();
  }
  try { writeToConnection(conn, dmInviteFrame(roomKey, room, normPeerId(remoteId))); } catch {}
}

// Invites still waiting on the person behind this connection. One already
// accepted is never sent again: the other side holds its key. Nor one shown in
// a chat already open with them: that chat is theirs.
function shareDMInvites(conn, remoteId, fullId) {
  for (const [rk, room] of Object.entries(savedData.rooms)) {
    if (room.isDM && room.pendingAcceptance && !room.mergedInto) sendDMInvite(conn, rk, room, remoteId, fullId);
  }
}

// A desktop restored from another desktop starts with a copy of that
// desktop's store, so a feed opened there by name is the same hypercore as
// the other desktop's. Both appending to it would fork it, and hypercore then
// freezes the core for good. PeerSky gives such a desktop a network key of
// its own, so a device whose key is not its store's own keeps its room feeds
// under that key, starting from what the copy already held.
let feedSuffixFor = null;

function roomFeedSuffix(sdk) {
  if (feedSuffixFor?.sdk !== sdk) {
    feedSuffixFor = {
      sdk,
      suffix: (async () => {
        try {
          const own = await sdk.corestore.createKeyPair("noise");
          if (own?.publicKey && sdk.publicKey && !b4a.equals(own.publicKey, sdk.publicKey)) {
            return b4a.toString(sdk.publicKey, "hex").slice(0, 16);
          }
        } catch {}
        return "";
      })(),
    };
  }
  return feedSuffixFor.suffix;
}

async function openRoomFeed(sdk, roomKey) {
  const suffix = await roomFeedSuffix(sdk);
  const feed = sdk.corestore.get({ name: suffix ? `chat-${roomKey}-${suffix}` : "chat-" + roomKey, valueEncoding: "json" });
  await feed.ready();
  if (suffix && feed.length === 0) await copyRoomFeed(sdk, roomKey, feed);
  return feed;
}

async function copyRoomFeed(sdk, roomKey, feed) {
  // Read only: the other desktop still writes the original.
  const copied = sdk.corestore.get({ name: "chat-" + roomKey, valueEncoding: "json" });
  try {
    await copied.ready();
    for (let i = 0; i < copied.length; i++) {
      const entry = await copied.get(i, { wait: false }).catch(() => null);
      if (entry) await feed.append(entry);
    }
  } catch (error) {
    console.warn(`[chat] Copy of ${roomKey.slice(0, 8)}: ${error.message}`);
  } finally {
    await copied.close().catch(() => {});
  }
}

async function joinRoom(sdk, roomKey) {
  // The feed before anyone hears we are in the room. A peer starts sending the
  // moment our proof reaches it, and whatever came in while there was nowhere
  // to keep it was dropped. The first message of a new direct conversation,
  // sent the instant it was accepted, never showed up.
  let feedError = null;
  try {
    await openFeed(sdk, roomKey);
  } catch (error) {
    feedError = error;
  }
  // Left while the feed was opening.
  if (!savedData.rooms[roomKey]) return;

  if (!joinedRooms.has(roomKey)) {
    // Advertise the room even when its feed would not open. A damaged or
    // temporarily unavailable local feed must not make the peer invisible.
    const topic = deriveTopic(roomKey);
    const discoveryKey = topicHex(topic);
    discoveryKeys.set(discoveryKey, roomKey);
    try {
      sdk.join(topic, { client: true, server: true });
      joinedRooms.add(roomKey);
    } catch (error) {
      discoveryKeys.delete(discoveryKey);
      throw error;
    }

    // Proofs are made per connection, so each peer gets its own frame.
    for (const peer of peers) {
      if (!peer.conn.destroyed) shareTopics(peer.conn);
    }

    try {
      await sdk.swarm.flush();
    } catch (error) {
      console.warn(`[chat] Discovery flush ${roomKey.slice(0, 8)}: ${error.message}`);
    }
  }

  // A room that moved, whose two weeks ran out while it was joining: its
  // timer found it not joined yet, so it is left here.
  leaveMovedRoom(roomKey);

  if (feedError) throw feedError;
}

// One opening per room, and a second join waits for all of it, not just the
// open. Two joins at once would both copy a restored desktop's history in, and
// both listen for appends.
function openFeed(sdk, roomKey) {
  if (!roomFeeds[roomKey] && !openingFeeds.has(roomKey)) {
    openingFeeds.set(roomKey, setUpFeed(sdk, roomKey).finally(() => openingFeeds.delete(roomKey)));
  }
  return openingFeeds.get(roomKey);
}

// A room's feed, opened again if it closed. hypercore closes every session of
// a feed it finds two versions of, which left the room empty until a restart.
async function liveFeed(roomKey) {
  if (!isValidRoomKey(roomKey)) return null;
  const feed = roomFeeds[roomKey];
  if (feed && !feed.closing && !feed.closed) return feed;
  if (feed) {
    delete roomFeeds[roomKey];
    console.warn(`[chat] Feed of ${roomKey.slice(0, 8)} was closed, opening it again`);
  }
  const room = savedData.rooms[roomKey];
  if (!chatSdk || !room || room.passedThrough) return null;
  await openFeed(chatSdk, roomKey).catch(() => {});
  return roomFeeds[roomKey] || null;
}

async function setUpFeed(sdk, roomKey) {
  const feed = await openRoomFeed(sdk, roomKey);
  roomFeeds[roomKey] = feed;

  // A last message kept as a file's address, from before the chat list named
  // files, is read again here and gets the file's name.
  const last = savedData.rooms[roomKey]?.lastMessage;
  const stale = previewNeedsName(last);
  let lastEntry = null;
  for (let i = 0; i < feed.length; i++) {
    try {
      const e = await feed.get(i);
      if (e.id) seenIds.add(e.id);
      noteOwnMessage(e);
      if (stale && !e.type && e.ts === last.timestamp && e.sender === last.sender) lastEntry = e;
    } catch {}
  }
  const room = savedData.rooms[roomKey];
  if (room && lastEntry) {
    try {
      room.lastMessage = lastMessageOf(feedEntryToMsg(lastEntry, roomKey));
      debouncePersist();
    } catch {}
  }

  feed.on("append", async () => {
    try {
      const entry = await feed.get(feed.length - 1);
      const msg = feedEntryToMsg(entry, roomKey);
      if (reactsToOwnMessage(entry)) msg.onOwnMessage = true;
      // Something new in a room that moved, from somebody who has not moved
      // yet, shows in the room it went to, with its own room's key for files.
      const shown = finalRoomKey(roomKey);
      if (shown !== roomKey && msg.type !== "system" && msg.type !== "reaction") msg.roomKey = roomKey;

      for (const s of roomSseClients[shown] || []) {
        try { s.write(`data: ${JSON.stringify(msg)}\n\n`); } catch {}
      }

      broadcastGlobal("message", { ...msg, roomKey: shown });

      const room = savedData.rooms[shown];
      if (room) {
        const isSystem = msg.type === "system";
        const isReaction = msg.type === "reaction";
        // Written by the one it asked: they took the request. The room the
        // message is in, which may be shown in another chat with them.
        const asked = savedData.rooms[roomKey];
        if (!isSystem && !isReaction && asked?.isDM && (asked.pendingAcceptance || asked.rejected) && asked.dmWith && msg.sender &&
            normPeerId(msg.sender) === normPeerId(asked.dmWith)) {
          asked.pendingAcceptance = false;
          asked.rejected = false;
          debouncePersist();
          emitRoomUpdate(roomKey);
          mergeDirectChats();
        }
        const msgText = typeof msg.message === "string" ? msg.message : "";
        // A file shows by its name, or as a photo or video, not its address.
        // The newest stays: see newestLastMessage.
        if (!isSystem && !isReaction && msgText) room.lastMessage = newestLastMessage(room.lastMessage, lastMessageOf(msg));
        if (isReaction && msg.emoji) {
          room.lastMessage = newestLastMessage(room.lastMessage, {
            sender: msg.sender,
            senderName: msg.senderName,
            message: `reacted ${msg.emoji}`,
            timestamp: msg.timestamp,
          });
        }

        // The newest message or reaction the chat has, by its own time, which
        // the preview holds back to the clock: a chat read is read as far as
        // this, a sender's clock a little ahead or not.
        const said = !isSystem && (isReaction ? !!msg.emoji : !!msgText) && !!msg.sender && !isPeerBlocked(msg.sender);
        if (said) room.newestAt = laterRead(room.newestAt, msg.timestamp);

        // A chat on screen is read as it arrives, as far as the message's own
        // time, which a sender's clock can put a little ahead of ours. So it
        // is on the person's other devices.
        if (!isSystem && shown === activeRoom) {
          const at = Math.min(Number(msg.timestamp) || 0, Date.now() + 10 * 60_000);
          room.lastReadTs = Math.max(room.lastReadTs || 0, Date.now(), at);
          if (said) readTo(shown, room.newestAt);
        }
        // Read already, on another of the person's devices: history that comes
        // after it said so.
        const wasRead = readAlready(msg.timestamp, room.readUpTo);
        // What you wrote on another of your devices is not news to you.
        if (!isSystem && !isReaction && shown !== activeRoom && !isOwnSender(msg.sender) && !wasRead) {
          room.unreadCount = (room.unreadCount || 0) + 1;
          const uname = savedData.profile?.username;
          const names = Object.values(room.members || {}).map((member) => member?.username);
          if (uname && mentionsPerson(msgText, names, [uname, myName()])) {
            room.unreadMentions = (room.unreadMentions || 0) + 1;
          }
        }
        if (msg.onOwnMessage && shown !== activeRoom && !wasRead) {
          room.unreadCount = (room.unreadCount || 0) + 1;
        }
        emitRoomUpdate(shown);
        debouncePersist();
      }
    } catch (err) {
      console.error("[chat] Append error:", err.message);
    }
  });
}

// A room as another of this person's devices takes it, with its key. Null for
// one not worth having there: one this device was removed from, and a direct
// conversation the other person has not accepted, declined or blocked, which
// would only send them a second request.
function sharedRoomEntry(roomKey) {
  const room = savedData.rooms[roomKey];
  // A room that moved is where it went now.
  if (!room || room.movedTo || !isValidRoomKey(roomKey) || isRemovedFromRoom(roomKey)) return null;
  if (room.isDM && (room.pendingAcceptance || room.rejected || room.blockedByPeer || !room.dmWith)) return null;
  return {
    roomKey,
    name: room.name,
    bio: room.bio,
    link: room.link,
    isDM: !!room.isDM,
    dmWith: room.dmWith || "",
    // Who a direct chat is with, as this device knows them, so each of this
    // person's devices shows it with their other chats with that person.
    ...(room.isDM && room.dmWithKey && { dmWithKey: room.dmWithKey }),
    ...(room.isDM && room.dmPerson && { dmPerson: room.dmPerson }),
    ...(room.isDM && room.partnerTicket && { partnerTicket: room.partnerTicket }),
    createdAt: room.createdAt,
    joinedAt: room.joinedAt || 0,
    createdBy: room.createdBy || (room.isHost ? localId : ""),
    createdByName: room.createdByName || "",
    creatorKey: room.creatorKey || (room.isHost ? localKey : ""),
    ...(creatorProofFor(roomKey) && { creatorProof: creatorProofFor(roomKey) }),
    // The person's own other device reads the room's history as this one does.
    ...(roomChainFor(roomKey) && { chain: roomChainFor(roomKey) }),
  };
}

function sharedRoomEntries() {
  return Object.keys(savedData.rooms).map(sharedRoomEntry).filter(Boolean);
}

// The topic this person's devices meet under, joined while there is a link.
// See devicesTopic in lib/device-link.js.
let devicesTopicHex = "";

function joinDevicesTopic(sdk = chatSdk) {
  const topic = devicesTopic(savedData.link);
  const hex = topic ? topic.toString("hex") : "";
  if (!sdk || hex === devicesTopicHex) return;
  if (devicesTopicHex) {
    try { sdk.leave?.(Buffer.from(devicesTopicHex, "hex")); } catch {}
  }
  devicesTopicHex = hex;
  if (!topic) return;
  try {
    sdk.join(topic, { client: true, server: true });
  } catch (err) {
    console.warn("[chat] Could not look for your other devices:", err?.message || err);
  }
}

// Whether PeerChat's own file is locked with safe storage that did not open
// here. PeerChat then has no name and no rooms, and a transfer made now would
// go without them, so a send stops instead. retry: the file is tried once
// more first. Its rooms are joined at the next initChat, which a transfer's
// resume runs.
export function chatDataLocked({ retry = false } = {}) {
  if (retry && dataLocked) loadData();
  return dataLocked;
}

// For a transfer to another of this person's devices: the link, the label
// the other device takes, the profile and every room with its key. The link is
// made here the first time, which makes this the device the name was made on.
// Null until a name is set.
export function exportChatTransfer({ targetType = "desktop" } = {}) {
  if (!savedData.profile?.username) return null;
  if (!savedData.link) savedData.link = createLink("desktop");
  const rooms = sharedRoomEntries();
  // The lowest one free among the devices seen, this one's too. Nothing is
  // kept for it: a transfer never used leaves its number free, and one sent
  // to the same device again carries the same label.
  const seen = [...(savedData.deviceLabels || []), savedData.device?.label];
  const label = nextLabel(seen, targetType === "mobile" ? "mobile" : "desktop");
  persistData();
  joinDevicesTopic();
  return makeTransfer({
    link: savedData.link,
    label,
    profile: savedData.profile,
    rooms,
  });
}

// Puts a transfer from another of this person's devices in place and returns
// the rooms it added. A device holding another link, or none, takes the
// person's link, name and the label it was given. One already holding this
// link keeps its label and takes the name only when it is newer. adopt: this
// device was just made from the one that sent it (a desktop restored from
// another desktop), so it takes its label even though it has the link.
function applyChatTransfer(transfer, { adopt = false } = {}) {
  const sameLink = !!savedData.link && linkId(savedData.link) === linkId(transfer.link);
  // Devices proven with another link are not this person's, and nor are the
  // labels they went by.
  if (!sameLink) {
    siblingIds.clear();
    savedData.deviceLabels = [];
  }
  if (!sameLink || adopt) {
    savedData.link = { ...transfer.link, labels: mergeLabels(transfer.link.labels, [transfer.label]) };
    savedData.device = { label: transfer.label };
    if (transfer.profile) {
      savedData.profile = { ...savedData.profile, ...transfer.profile, createdAt: savedData.profile?.createdAt || Date.now() };
    }
  } else {
    savedData.link = { ...savedData.link, labels: mergeLabels(savedData.link.labels, transfer.link.labels) };
    // Sent again with a lower number than this desktop has, as one an earlier
    // PeerChat numbered too high gets when the person sends to it again.
    if (takesLowerLabel(savedData.device?.label, transfer.label)) savedData.device = { label: transfer.label };
    const ourAt = Number.isSafeInteger(savedData.profile?.at) ? savedData.profile.at : 0;
    if (transfer.profile && transfer.profile.at > ourAt) savedData.profile = { ...savedData.profile, ...transfer.profile };
  }

  const added = addRooms(transfer.rooms);
  persistData();
  return added;
}

// Adds rooms from another of this person's devices and returns the new ones.
// A room left here stays left.
function addRooms(rooms) {
  const added = [];
  for (const room of rooms) {
    const existing = savedData.rooms[room.roomKey];
    if (existing) {
      // A copied chat file carries keys the keychain here cannot open.
      existing.roomKey = room.roomKey;
      if (room.creatorKey && !existing.creatorKey) existing.creatorKey = room.creatorKey;
      if (room.creatorProof && !existing.creatorProof &&
          checkCreatorProof(room.roomKey, resolveCreatorKey(room.roomKey, existing.creatorKey), room.creatorProof)) {
        existing.creatorProof = room.creatorProof;
      }
      if (room.chain && roomRotates(room.roomKey)) existing.chain = earlierKeyChain(existing.chain, room.chain);
      if (existing.isDM && room.isDM && existing.dmWith === room.dmWith) takeSiblingChat(existing, room);
      continue;
    }
    if (savedData.leftRooms?.[room.roomKey]) continue;
    savedData.rooms[room.roomKey] = {
      roomKey: room.roomKey,
      isHost: !!room.creatorKey && room.creatorKey === localKey,
      name: room.name || room.roomKey.slice(0, 8) + "...",
      bio: room.bio,
      link: room.link,
      createdAt: room.createdAt || Date.now(),
      ...(room.joinedAt ? { joinedAt: room.joinedAt } : {}),
      createdBy: room.createdBy,
      createdByName: room.createdByName,
      isPinned: false, isMuted: false,
      unreadCount: 0, unreadMentions: 0,
      lastMessage: null, members: {},
      moderation: { ...DEFAULT_ROOM_MODERATION },
      creatorKey: room.creatorKey,
      ...(room.creatorProof && checkCreatorProof(room.roomKey, room.creatorKey, room.creatorProof) && { creatorProof: room.creatorProof }),
      bans: [],
      ...(room.chain && roomRotates(room.roomKey) && { chain: room.chain }),
      ...(room.isDM ? { isDM: true, dmWith: room.dmWith } : {}),
    };
    if (room.isDM) takeSiblingChat(savedData.rooms[room.roomKey], room);
    added.push(room.roomKey);
  }
  return added;
}

// What another of this person's devices knows of who a direct chat is with,
// where this one does not: the key, and the person and their ticket only for
// that key. A request for it waiting here is answered by the chat itself.
function takeSiblingChat(existing, room) {
  if (!existing.dmWithKey && room.dmWithKey) existing.dmWithKey = room.dmWithKey;
  if (existing.dmWithKey === (room.dmWithKey || existing.dmWithKey)) {
    if (!existing.dmPerson && room.dmPerson && room.dmPerson !== ownPersonKey()) existing.dmPerson = room.dmPerson;
    if (!existing.partnerTicket && room.partnerTicket) existing.partnerTicket = room.partnerTicket;
  }
  if (savedData.pendingDMs?.[room.roomKey]) delete savedData.pendingDMs[room.roomKey];
}

async function joinAddedRooms(added, why) {
  if (!chatSdk) return;
  for (const roomKey of added) {
    await joinRoom(chatSdk, roomKey).catch((error) => {
      console.error(`[chat] Join from ${why} ${roomKey.slice(0, 8)}: ${error.message}`);
    });
    announceRoomJoin(roomKey);
    emitRoomUpdate(roomKey);
  }
}

// Rooms are offered only to a peer whose profile proved, on its own
// connection, that it is another of this person's devices.
function siblingFor(conn) {
  const entry = peerForConnection(conn) || pendingPeers.get(conn);
  return entry?.sibling ? entry : null;
}

function sendRoomsToSibling(conn, rooms) {
  const sibling = siblingFor(conn);
  if (!sibling) return;
  // Never a room that device was removed from, under its key now or one from
  // before a move: a stolen phone removed from a room would get the new key
  // from its owner's desktop.
  const allowed = rooms.filter((entry) =>
    ![...roomsBefore(entry.roomKey), entry.roomKey].some((rk) => isPeerRemovedFromRoom(rk, sibling)));
  if (!allowed.length) return;
  try { writeToConnection(conn, JSON.stringify({ type: "link-rooms", rooms: allowed }) + "\n"); } catch {}
}

// A room joined here goes to this person's other devices that are online.
// The rest get it with every room the next time they connect.
function offerRoomToSiblings(roomKey) {
  const entry = sharedRoomEntry(roomKey);
  if (!entry) return;
  for (const peer of peers) {
    if (peer.sibling && !peer.conn.destroyed) sendRoomsToSibling(peer.conn, [entry]);
  }
}

// A chat read here as far as a message's time: kept, and told to the person's
// other devices.
function readTo(roomKey, at) {
  const room = savedData.rooms[roomKey];
  if (!room) return;
  const next = laterRead(room.readUpTo, at);
  if (next === readTime(room.readUpTo)) return;
  room.readUpTo = next;
  debouncePersist();
  readChanged(roomKey);
}

// How far a chat is read goes to the person's other devices that are online,
// a moment later and many chats at once, but not back to the one it came
// from. The rest hear it when they next connect (sendReads).
function readChanged(roomKey, from = null) {
  const source = readsDue.has(roomKey) && readsDue.get(roomKey) !== from ? null : from;
  readsDue.set(roomKey, source);
  if (readsTimer) return;
  readsTimer = setTimeout(() => {
    readsTimer = null;
    sendDueReads();
  }, READ_SEND_DELAY_MS);
  readsTimer.unref?.();
}

function sendDueReads() {
  const due = [...readsDue];
  readsDue.clear();
  for (const peer of peers) {
    if (!peer.sibling || peer.conn.destroyed) continue;
    sendReads(peer.conn, due.filter(([, from]) => from !== peer.conn).map(([rk]) => rk));
  }
}

// How far each of these chats is read, to one of the person's devices. A chat
// that moved or shows in another goes as that one.
function sendReads(conn, roomKeys) {
  if (!siblingFor(conn) || !savedData.link) return;
  const reads = [];
  for (const rk of roomKeys) {
    const room = savedData.rooms[rk];
    if (!room || !isValidRoomKey(rk) || room.movedTo || room.mergedInto || !readTime(room.readUpTo)) continue;
    reads.push([wireTopic(rk), room.readUpTo]);
  }
  for (const frame of readFrames(reads)) {
    try { writeToConnection(conn, JSON.stringify(frame) + "\n"); } catch {}
  }
}

function consumeReadRate(peer) {
  const now = Date.now();
  if (!peer.readRate || now >= peer.readRate.resetsAt) {
    peer.readRate = { count: 1, resetsAt: now + RATE_WINDOW_MS };
    return true;
  }
  if (peer.readRate.count >= MAX_READ_FRAMES_PER_WINDOW) return false;
  peer.readRate.count += 1;
  return true;
}

// Chats read as far as these times on another of the person's devices are read
// here as far, and what came after stays unread. A chat this device does not
// have is skipped, and nothing ever becomes unread from this. The page hears
// it as room-read.
async function takeSiblingReads(conn, reads) {
  let changed = false;
  for (const [topic, at] of reads) {
    const roomKey = discoveryKeys.get(topic);
    if (!roomKey || !savedData.rooms[roomKey]) continue;
    const shown = finalRoomKey(roomKey);
    const room = savedData.rooms[shown];
    if (!room || at <= readTime(room.readUpTo)) continue;
    room.readUpTo = at;
    // The New Messages line goes after what was read there, and no later
    // than now.
    room.lastReadTs = Math.max(room.lastReadTs || 0, Math.min(at, Date.now()));
    changed = true;
    readChanged(shown, conn);
    if (shown !== activeRoom && room.unreadCount > 0) {
      const counted = room.unreadCount;
      const newest = newestIn(room);
      const left = newest && newest <= at ? { count: 0, mentions: 0 } : await unreadAfter(shown, at);
      // Whatever came in while this was counted counts as well.
      const since = Math.max(0, (room.unreadCount || 0) - counted);
      room.unreadCount = Math.min(room.unreadCount || 0, left.count + since);
      room.unreadMentions = Math.min(room.unreadMentions || 0, left.mentions + since, room.unreadCount);
    }
    broadcastGlobal("room-read", {
      roomKey: shown,
      readUpTo: room.readUpTo,
      lastReadTs: room.lastReadTs,
      unreadCount: room.unreadCount || 0,
      unreadMentions: room.unreadMentions || 0,
    });
  }
  if (changed) debouncePersist();
}

// Entries read back from the end of each of a chat's logs, at most, when
// counting what is still unread in it. More than any chat has unread.
const MAX_UNREAD_SCAN = 1000;

// What a chat holds from after `at` that counts as unread, as a message coming
// in counts: messages from other people, not from someone blocked, and their
// reactions to this person's own messages.
async function unreadAfter(shown, at) {
  const room = savedData.rooms[shown];
  const uname = savedData.profile?.username;
  const names = Object.values(room?.members || {}).map((member) => member?.username);
  let count = 0;
  let mentions = 0;
  for (const key of [...roomsBefore(shown), ...mergedRooms(shown), shown]) {
    const feed = roomFeeds[key];
    if (!feed) continue;
    for (let i = feed.length - 1; i >= Math.max(0, feed.length - MAX_UNREAD_SCAN); i--) {
      let entry;
      try { entry = await feed.get(i); } catch { continue; }
      if (!entry || entry.type === "system" || !(Number(entry.ts) > at)) continue;
      if (!entry.sender || isOwnSender(entry.sender) || isPeerBlocked(entry.sender)) continue;
      if (entry.type === "reaction") {
        if (reactsToOwnMessage(entry)) count += 1;
        continue;
      }
      count += 1;
      if (!uname) continue;
      try {
        const text = feedEntryToMsg(entry, key).message;
        if (typeof text === "string" && mentionsPerson(text, names, [uname, myName()])) mentions += 1;
      } catch {}
    }
  }
  return { count, mentions };
}

async function takeSiblingRooms(list) {
  const added = addRooms(normalizeSharedRooms(list));
  // Before any is joined, so a chat with somebody already here never shows
  // on its own while it joins.
  directChatsChanged();
  // A room already here may have learned something from it too, such as an
  // earlier start of its key chain, so this is saved either way.
  if (!added.length) {
    debouncePersist();
    return;
  }
  persistData();
  await joinAddedRooms(added, "your other device");
}

// A transfer taken while PeerChat runs, as when a phone sends its rooms to
// this desktop. The new rooms are joined straight away.
export async function importChatTransfer(raw, options = {}) {
  const transfer = normalizeTransfer(raw);
  if (!transfer) return { ok: false, added: 0 };
  const added = applyChatTransfer(transfer, options);
  // Chats it brings with somebody already here show as one, as on a start.
  directChatsChanged();
  joinDevicesTopic();
  await joinAddedRooms(added, "transfer");
  reshareProfile();
  return { ok: true, added: added.length, label: savedData.device?.label || "" };
}

function takeIncomingTransfer() {
  if (!dataPath) return;
  const incomingPath = dataPath.replace(/[^/\\]+$/, CHAT_INCOMING);
  if (!existsSync(incomingPath)) return;
  try {
    const transfer = normalizeTransfer(JSON.parse(readFileSync(incomingPath, "utf8")));
    if (transfer) applyChatTransfer(transfer, { adopt: true });
  } catch (err) {
    console.error("[chat] Incoming transfer failed:", err.message);
  }
  try { unlinkSync(incomingPath); } catch {}
}

export function initChat(sdk, options = {}) {
  if (options.safeStorage) safeStore = options.safeStorage;
  if (options.storagePath) dataPath = options.storagePath;
  localId = sdk.publicKey ? b4a.toString(sdk.publicKey, "hex").slice(0, 8).toLowerCase() : "local";
  // The whole key. The eight characters above are a label; a removal is checked
  // against this. See lib/room-moderation.js.
  localKey = sdk.publicKey ? b4a.toString(sdk.publicKey, "hex").toLowerCase() : "";
  signingKeys = null;
  signingKeysLoading = loadSigningKeys(sdk, options).catch(() => {});
  identityGate = typeof options.identityGate === "function" ? options.identityGate : null;

  initModeration().catch((e) => console.warn("[chat] Moderation blocklist load failed:", e.message));

  // PeerSky makes the SDK again after a backup or a transfer closes the
  // stores for a copy. The last one's topics and feeds went with it, so every
  // room is joined again on this one. Without this the rooms were never
  // announced again, and nothing could be sent or heard until a restart.
  if (chatSdk && chatSdk !== sdk) {
    joinedRooms.clear();
    devicesTopicHex = "";
    for (const roomKey of Object.keys(roomFeeds)) delete roomFeeds[roomKey];
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
      persistData();
    }
  }

  loadData();
  chatSdk = sdk;
  takeIncomingTransfer();
  // Direct chats with one person that an earlier PeerChat kept apart, as when
  // two of this person's devices each messaged them, show as one from now on.
  learnStoredChatPersons();
  mergeDirectChats();
  // Where this person's other devices are found, with or without a room.
  joinDevicesTopic(sdk);

  // A room this device made under another key, as on a desktop restored from
  // another desktop, is not this device's to run: the creator key says who is.
  for (const room of Object.values(savedData.rooms || {})) {
    if (room?.isHost && room.creatorKey && room.creatorKey !== localKey) room.isHost = false;
  }

  // After loadData, not before it: there are no rooms to walk until the file
  // has been read. A room made before any of this has no creator key on record,
  // and the device that made it is the only one that can fill that in.
  let filledCreatorKey = false;
  for (const room of Object.values(savedData.rooms || {})) {
    if (!room || room.isDM) continue;
    if (room.isHost && !room.creatorKey) {
      room.creatorKey = localKey;
      filledCreatorKey = true;
    }
    room.bans = normalizeRoomBans(room.bans);
  }
  if (filledCreatorKey) persistData();

  // Unref'd so a peer-count heartbeat never keeps a process alive on its own.
  setInterval(() => {
    if (globalSseClients.length > 0) sendPeerCount();
  }, 10_000).unref?.();

  // Nothing listens for the swarm's topic changes. Anyone can announce a
  // topic, so being found under one opens nothing, and our proofs already go
  // out when a connection opens, when we join a room, when a peer opens one
  // with us, and on every ping. The LAN swarm reports a change on every mDNS
  // sighting, and answering each with a frame of proofs ran through the other
  // side's control budget, which then dropped the proof for a new room.

  // On the local network a connection's key is made up for that network and
  // says nothing about who is on the other end. Who they are is proven inside
  // the channel, and only to someone who shares a room or this person's
  // device link (identityGate from @p2plabs/hyperdht-mdns, which PeerSky
  // passes in). From then on they are the person they proved to be.
  sdk.swarm.on("connection", (conn, info = {}) => {
    if (info.lan && info.ephemeral && identityGate) {
      conn.on("error", () => {});
      const release = holdChatTransport(conn);
      identifyOnLan(conn)
        .then((remoteKey) => {
          if (remoteKey && !conn.destroyed) handleConnection(conn, info, remoteKey, true);
        })
        .catch(() => {})
        .finally(release);
      return;
    }
    handleConnection(conn, info, conn.remotePublicKey, false);
  });

  function handleConnection(conn, info, remoteKey, proven) {
    const remoteId = remoteKey
      ? b4a.toString(remoteKey, "hex").slice(0, 8).toLowerCase()
      : "peer";
    const fullId = remoteKey
      ? b4a.toString(remoteKey, "hex").toLowerCase()
      : remoteId;

    // Found under one of our topics, or arriving without any (server-side
    // connections do). Either way it starts in no room: rooms open one by one
    // as the peer proves it holds their keys.
    const foundUnderOurs = sharedRoomsFromTopics(info.topics, discoveryKeys).length > 0;
    // Or under the topic this person's devices meet under, which they look
    // for with no room at all.
    const foundOurDevices = !!devicesTopicHex && (info.topics || []).some((topic) => {
      try { return b4a.toString(topic, "hex").toLowerCase() === devicesTopicHex; } catch { return false; }
    });
    const isChat = proven || foundUnderOurs || foundOurDevices ||
      (!info.topics?.length && (discoveryKeys.size > 0 || !!devicesTopicHex));

    if (!isChat) {
      conn.on("error", () => {});
      return;
    }

    // Found again under another topic: the connection already has its chat.
    if (chatTransports.has(conn)) return;

    conn.on("error", (e) => console.error(`[chat] Peer [${remoteId}]:`, e.message));

    let buf = "";
    let active = false;
    let pingTimer = null;
    const peer = { conn, id: remoteId, fullId, rooms: [], lan: !!info.lan, handshake: false, passes: false };
    pendingPeers.set(conn, peer);
    const source = { conn, remoteId, fullId };

    // Protomux fires onopen synchronously when the remote open frame is
    // already buffered - before chatTransports.set below has run - and every
    // writeToConnection in activatePeer would then throw into silent catches
    // (no topics, profile, meta or join announcements for this peer). Defer
    // activation one tick so the transport is always registered first.
    // onopen can fire synchronously, before chatTransports.set below; activate
    // a tick later and only once the channel is open on both ends.
    const transport = attachChatTransport(conn, handleChatData, {
      onopen: () => setImmediate(() => {
        const t = chatTransports.get(conn);
        if (!t) return;
        t.ready().then(() => activatePeer()).catch(() => {});
      }),
      onclose: deactivatePeer,
    });
    if (!transport) {
      pendingPeers.delete(conn);
      return;
    }
    chatTransports.set(conn, transport);

    function activatePeer() {
      if (active || conn.destroyed) return;
      active = true;
      pendingPeers.delete(conn);
      peers.push(peer);
      rememberProvenKey(remoteId, fullId);
      broadcastPeerCountNow();
      broadcastGlobal("peer-status", { peerId: remoteId, isOnline: true });
      // Whether they are away comes again on this connection, once a room
      // opens on it. Somebody still here on another connection, or back from
      // a redial inside the grace, stays as away as they last said: taking
      // every new connection as here turned an away dot green until their
      // next presence frame, again on each redial, which was the blinking.
      // Anyone else starts as here, which is all an older build can be.
      const goneAt = lastGoneAt.get(remoteId);
      lastGoneAt.delete(remoteId);
      const stillHere = peers.some((candidate) => candidate !== peer && candidate.id === remoteId && !candidate.conn.destroyed) ||
        (goneAt !== undefined && Date.now() - goneAt < PEER_PRESENCE_GRACE_MS);
      if (!stillHere && idlePeers.delete(remoteId)) broadcastGlobal("peer-idle", { peerId: remoteId, idle: false });

      // Our proofs, and any invite waiting on this person. Nothing about a
      // room goes out here: a room opens when the peer proves it holds the key,
      // and everything about it goes then (shareRoomsWith).
      shareTopics(conn);
      shareDMInvites(conn, remoteId, fullId);

      pingTimer = setInterval(() => {
        if (conn.destroyed) { clearInterval(pingTimer); return; }
        try { writeToConnection(conn, JSON.stringify({ type: "ping" }) + "\n"); } catch {}
        // Idempotent re-announce; heals any lost activation-time frame.
        shareTopics(conn);
      }, PING_MS);
    }

    function deactivatePeer() {
      pendingPeers.delete(conn);
      if (!active) return;
      active = false;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      peers = peers.filter((candidate) => candidate.conn !== conn);
      broadcastPeerCountDelayed();
      const stillConnected = peers.some((candidate) =>
        candidate.id === remoteId && !candidate.conn.destroyed
      );
      if (!stillConnected) {
        lastGoneAt.set(remoteId, Date.now());
        broadcastGlobal("peer-status", { peerId: remoteId, isOnline: false });
      }
    }

    function handleChatData(raw) {
      buf += raw.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      // Longer than any line this side would read, and still no end to it: a
      // peer sending that is only growing this process until it runs out of
      // memory, so the connection goes.
      if (buf.length > MAX_MSG_LEN * 4) {
        buf = "";
        conn.destroy();
        return;
      }
      for (const line of lines) {
        if (!line) continue;
        try {
          if (line.length > MAX_MSG_LEN * 4) continue;
          const msg = fromWire(JSON.parse(line));
          if (!msg) continue;

          // Who made a room, shown by the secret behind its key, counts from
          // anyone who proved they hold the key, a peer this device keeps out
          // of the room included. While it has the creator only on somebody's
          // word, that somebody may have removed the very people who can set
          // it right, or moved the room away from them. A proof can only name
          // the real creator. See takeCreatorProof.
          if (msg.type === "room-meta" && msg.creatorProof && msg.roomKey && isValidRoomKey(msg.roomKey)) {
            const room = savedData.rooms[msg.roomKey];
            const peerRecord = peerForConnection(conn);
            const keptOut = !!peerRecord && (peerRecord.closedRooms?.has(msg.roomKey) ||
              (peerSharesRoom(peerRecord, msg.roomKey) && isPeerRemovedFromRoom(msg.roomKey, peerRecord)));
            if (room && !room.isDM && keptOut && !creatorKeySettled(msg.roomKey, room) && consumeControlRate(peerRecord)) {
              const held = resolveCreatorKey(msg.roomKey, room.creatorKey);
              if (takeCreatorProof(msg.roomKey, room, msg.creatorKey, msg.creatorProof) &&
                  resolveCreatorKey(msg.roomKey, room.creatorKey) !== held) {
                creatorKeyChanged(msg.roomKey, conn);
                persistData();
                emitRoomUpdate(msg.roomKey);
              }
            }
          }

          if (
            msg.roomKey &&
            !DM_CONTROL_TYPES.has(msg.type) &&
            !connectionSharesRoom(conn, msg.roomKey)
          ) continue;

          // Scoped to the one-to-one room, not the peer, so a block never
          // silences someone in a room you both belong to.
          if (msg.roomKey && !DM_CONTROL_TYPES.has(msg.type)) {
            const dmRoom = savedData.rooms[msg.roomKey];
            if (dmRoom?.isDM && normPeerId(dmRoom.dmWith) === remoteId && isPeerBlocked(remoteId)) continue;
          }

          if (msg.type === "ping") {
            try { writeToConnection(conn, JSON.stringify({ type: "pong" }) + "\n"); } catch {}
            continue;
          }
          if (msg.type === "pong") continue;

          if (msg.type === "topics") {
            const peerEntry = peerForConnection(conn) || pendingPeers.get(conn);
            if (peerEntry && Array.isArray(msg.rooms)) {
              peerEntry.handshake = true;
              // A newer build passes messages on and takes them passed on. See passOn.
              if (msg.pass === true) peerEntry.passes = true;
              // Takes ids first, and asks for what it lacks. See passOn.
              if (msg.have === true) peerEntry.haves = true;
              // And takes a room's move to a new key. See lib/room-move.js.
              if (msg.move === true) peerEntry.moves = true;
              // Another of this person's devices, shown by the link, room or
              // no room. Our proofs and our profile go to it, and the proof in
              // the profile makes it a sibling, which then gets every room.
              if (!peerEntry.ownDevice && savedData.link &&
                  checkDevicesProof(savedData.link, conn.handshakeHash, conn.remotePublicKey, msg.devices)) {
                peerEntry.ownDevice = true;
                shareTopics(conn);
                shareProfile(conn, peerEntry.rooms);
              }
              const added = [];
              const farewells = [];
              for (const entry of msg.rooms.slice(0, MAX_SHARED_TOPICS)) {
                const topic = typeof entry?.topic === "string" ? entry.topic.toLowerCase() : "";
                // Unknown topics resolve to nothing, and a known one opens only
                // with a proof made with its key for this connection.
                const rk = discoveryKeys.get(topic);
                if (!rk || peerSharesRoom(peerEntry, rk)) continue;
                if (!checkRoomProof(rk, conn.handshakeHash, conn.remotePublicKey, entry.proof)) continue;
                // A direct chat this person left: the device holding it hears so.
                if (!savedData.rooms[rk]) {
                  if (savedData.farewells?.[rk] && !farewells.includes(rk)) farewells.push(rk);
                  continue;
                }
                // A room that moved opens only to somebody seen in it before.
                // Held here in case they prove to be another of this person's
                // devices once their profile comes.
                if (savedData.rooms[rk]?.movedTo && !movedRoomWelcomes(rk, peerEntry)) {
                  (peerEntry.closedRooms ||= new Set()).add(rk);
                  continue;
                }
                peerEntry.rooms.push(rk);
                added.push(rk);
                noteKnown(rk, peerEntry.fullId);
                // A direct chat is bound to the key that proved it.
                bindDirectChat(rk, peerEntry);
              }
              sendFarewells(conn, farewells);
              if (added.length) {
                // Our proofs before anything of ours about these rooms, or the
                // other side drops our join as coming from outside the room.
                // Every time, not once: one of these may be a room we joined
                // after the last frame of proofs went out on this connection.
                // The other side ignores rooms already open, so it settles.
                shareTopics(conn);
                shareRoomsWith(conn, added);
                // Back after a room moved: where it went.
                for (const rk of added) sendMoves(conn, rk);
                if (!peerEntry.presenceShared) {
                  peerEntry.presenceShared = true;
                  sharePresence(conn);
                }
                broadcastPeerCountNow();
              }
            }
            continue;
          }

          // Whether they are away, from someone in a room with us.
          if (msg.type === "presence") {
            const entry = peerForConnection(conn);
            if (!entry?.rooms.length || !takePresenceFrame(entry)) continue;
            const idle = msg.state === "idle";
            if (idle === idlePeers.has(remoteId)) continue;
            if (idle) idlePeers.add(remoteId);
            else idlePeers.delete(remoteId);
            broadcastGlobal("peer-idle", { peerId: remoteId, idle });
            continue;
          }

          if (msg.type === "profile") {
            if (msg.link && savedData.link && savedData.profile?.username &&
                checkProfileProof(savedData.link, msg.link, msg.avatar || null, fullId)) {
              if (!siblingIds.has(remoteId) && siblingIds.size < MAX_SIBLINGS) {
                siblingIds.add(remoteId);
                persistData();
              }
              const entry = peerForConnection(conn) || pendingPeers.get(conn);
              const first = entry && !entry.sibling;
              if (entry) entry.sibling = true;
              rememberDeviceLabel(msg.device);
              takeSiblingProfile(msg.link, msg.avatar || null);
              if (first) {
                // Every room this device is in, once per connection, and how
                // far each is read.
                sendRoomsToSibling(conn, sharedRoomEntries());
                sendReads(conn, Object.keys(savedData.rooms));
                // And a chat it asked for before it had proved itself here.
                for (const [rk, pending] of Object.entries(savedData.pendingDMs || {})) {
                  if (pending?.fromKey === fullId) acceptSiblingDM(rk);
                }
                // And where any room it is still in under an old key went.
                const reopened = [...(entry?.closedRooms || [])].filter((rk) => movedRoomWelcomes(rk, entry));
                for (const rk of reopened) {
                  entry.closedRooms.delete(rk);
                  if (!peerSharesRoom(entry, rk)) entry.rooms.push(rk);
                }
                if (reopened.length) {
                  shareRoomsWith(conn, reopened);
                  for (const rk of reopened) sendMoves(conn, rk);
                }
              }
            }
            if (msg.username) {
              const uname = clamp(msg.username, 50);
              const ubio = clamp(msg.bio, MAX_BIO_LEN);
              const uavatar = sanitizeAvatar(msg.avatar);
              // Only as this connection's own key signed it.
              const person = checkPersonProof(msg.person, fullId);
              const connectedEntry = peerForConnection(conn) || pendingPeers.get(conn);
              if (connectedEntry) connectedEntry.person = person;
              savedData.peerProfiles[remoteId] = {
                username: uname, bio: ubio, avatar: uavatar, updatedAt: Date.now(),
                ...(person && { person, fullKey: fullId }),
              };
              for (const room of Object.values(savedData.rooms)) {
                if (dmFromThem(room, remoteId, fullId)) {
                  room.name = uname;
                  room.bio = ubio || "";
                  room.avatar = uavatar;
                }
              }

              const peerEntry = peerForConnection(conn);
              const peerRoomKeys = Array.isArray(msg.rooms)
                ? msg.rooms.filter((rk) =>
                    isValidRoomKey(rk) &&
                    savedData.rooms[rk] &&
                    peerSharesRoom(peerEntry, rk)
                  )
                : (peerEntry?.rooms || []);
              for (const rk of peerRoomKeys) {
                const room = savedData.rooms[rk];
                if (!room) continue;
                if (!room.members) room.members = {};
                // Who they are, not when they joined. A room opens by proof and
                // the profile goes out with it, ahead of the join, so taking
                // the moment we heard it as their join time cut off what was
                // said between their join and their proof (the first message
                // in a direct message just accepted), and made the join look
                // like a reconnect, so nobody saw them arrive.
                room.members[remoteId] = {
                  ...(room.members[remoteId] || {}),
                  username: uname, bio: ubio, avatar: uavatar,
                };
              }
              debouncePersist();
              broadcastGlobal("member-update", { peerId: remoteId, username: uname, bio: ubio, avatar: uavatar, isOnline: true, rooms: peerRoomKeys });
              if (person) {
                removeLateDevices(remoteId, person);
                // The direct chats bound to this device are with this person,
                // and whatever this person's chats with them owe this device
                // goes to it.
                learnChatPerson(connectedEntry);
                reachPersonDevice(connectedEntry);
              }
            }
            continue;
          }

          if (msg.type === "join") {
            if (!msg.roomKey || !msg.peerId) continue;
            const joinPeerId = remoteId || msg.peerId;
            // Block join using the connection-level peer identity, not the self-reported body.
            if (moderationIsKicked(joinPeerId, msg.roomKey)) continue;
            // An id is no name. Phones announced themselves with theirs before
            // they had one, and it was written into the room as who joined.
            const realName = (name) => (name && name !== joinPeerId ? name : "");
            const joinName = realName(clamp(msg.username, 50)) ||
              realName(savedData.rooms[msg.roomKey]?.members?.[joinPeerId]?.username) ||
              realName(savedData.peerProfiles?.[joinPeerId]?.username);
            const room = savedData.rooms[msg.roomKey];
            // Someone without a name yet is not in the conversation: no member,
            // no line, no history until they join again with one.
            if (!joinName) {
              sendRoomMeta(conn, msg.roomKey);
              continue;
            }
            // Announcing a join does not undo a removal.
            if (room && isPeerBannedFromRoom(room.bans, { peerId: joinPeerId, connectionKey: fullId })) continue;
            const alreadyKnownMember = !!(room?.members?.[joinPeerId]?.joinedAt);
            const knownJoin = room?.members?.[joinPeerId]?.joinedAt;
            const announcedJoin = announcedJoinTs(msg.ts);
            if (room) {
              if (!room.members) room.members = {};
              room.members[joinPeerId] = {
                ...(room.members[joinPeerId] || {}),
                username: joinName,
                bio: clamp(msg.bio, MAX_BIO_LEN),
                avatar: sanitizeAvatar(msg.avatar),
                // This person's other device is in the room as of when the
                // person joined it, so the history since then goes to it too.
                joinedAt: knownJoin != null && !(siblingIds.has(joinPeerId) && announcedJoin < knownJoin)
                  ? knownJoin
                  : announcedJoin,
              };
              debouncePersist();
              broadcastGlobal("member-update", { peerId: joinPeerId, username: joinName, bio: clamp(msg.bio, MAX_BIO_LEN), avatar: sanitizeAvatar(msg.avatar), isOnline: true, rooms: [msg.roomKey], joinedAt: room.members[joinPeerId].joinedAt });
              // The other person's ticket for a direct chat comes with their join.
              if (fromPartner(room, conn, remoteId, fullId)) takePartnerTicket(room, msg.ticket);
              directChatBack(msg.roomKey, joinPeerId, announcedJoin);
            }

            const sysId = msg.id || `${wireTopic(msg.roomKey)}-${joinPeerId}-join-${msg.ts || Date.now()}`;
            if (roomFeeds[msg.roomKey] && !alreadyKnownMember && trackId(sysId)) {
              appendToFeed(msg.roomKey, { id: sysId, type: "system", text: `${joinName} joined`, ts: msg.ts || Date.now() }).catch(() => {});
            }

            // Explicitly send the meta back to the peer who just joined
            sendRoomMeta(conn, msg.roomKey); 
            syncRoomHistoryTo(conn, msg.roomKey).then(() => {
              if (!conn.destroyed) {
                try { writeToConnection(conn, JSON.stringify({ type: "sync-done" }) + "\n"); } catch {}
              }
            }).catch(() => {});
            continue;
          }

          if (msg.type === "dm-invite") {
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey)) continue;
            if (moderationIsKicked(remoteId, msg.roomKey)) continue;
            if (msg.toId && normPeerId(msg.toId) !== normPeerId(localId)) continue;
            if (isPeerBlocked(remoteId)) {
              // Tell them rather than dropping it silently, so the request does
              // not sit there looking like it is still pending.
              try {
                writeToConnection(conn, JSON.stringify({
                  type: "dm-blocked", roomKey: msg.roomKey, fromId: localId,
                }) + "\n");
              } catch {}
              continue;
            }
            // A key we already hold as something other than a conversation
            // with this person is not theirs to name.
            const claimed = savedData.rooms[msg.roomKey];
            if (claimed && !fromPartner(claimed, conn, remoteId, fullId)) continue;
            if (claimed) {
              takePartnerTicket(claimed, msg.ticket);
              try { writeToConnection(conn, dmAcceptFrame(msg.roomKey)); } catch {}
              continue;
            }

            const inviter = peerForConnection(conn) || pendingPeers.get(conn);
            // A chat this person already has with them, handed to this device,
            // which was away when it began: this person's own ticket for it
            // (see dmTicket) shows it is theirs, so it opens here with its
            // history and no request. One this device left stays left. Never
            // from this person's own devices, which pass rooms on with
            // link-rooms.
            if (!siblingFor(conn) && savedData.link && !savedData.leftRooms?.[msg.roomKey] &&
                checkDmTicket(savedData.link, msg.roomKey, msg.yourTicket)) {
              openOfferedChat(inviter, remoteId, fullId, msg).catch((error) => {
                console.error(`[chat] Chat from another of your devices ${msg.roomKey.slice(0, 8)}: ${error.message}`);
              });
              continue;
            }

            const fromName = clamp(msg.fromUsername, MAX_NAME_LEN) || remoteId;
            const fromAvatar = sanitizeAvatar(msg.fromAvatar);
            const fromBio = clamp(msg.fromBio, MAX_BIO_LEN);
            const since = msg.open === true ? offeredSince(msg.createdAt) : 0;
            const offer = {
              // The key it came from, which the answer goes back to and the
              // conversation is bound to once accepted, and the person that
              // connection proved it is.
              roomKey: msg.roomKey, fromId: remoteId, fromKey: fullId,
              ...(inviter?.person && { fromPerson: inviter.person }),
              ...(normalizeDeviceKey(msg.ticket) && { ticket: normalizeDeviceKey(msg.ticket) }),
              // A chat they already have going, offered to this device: it
              // opens with its history since it began.
              ...(since && { since }),
              fromUsername: fromName, fromAvatar, fromBio,
              receivedAt: Date.now(),
            };
            const openNow = () => {
              savedData.pendingDMs = { ...(savedData.pendingDMs || {}), [msg.roomKey]: offer };
              persistData();
              openWithoutRequest(msg.roomKey);
            };

            // Another device of somebody this person already has a chat with,
            // or has asked for one: theirs opens too, without a request, and
            // shows as the same chat. A request sent to someone's phone used
            // to wait as a second request beside the chat with their desktop.
            // See mergeDirectChats.
            // One this device left comes back only as a request.
            if (!siblingFor(conn) && !savedData.leftRooms?.[msg.roomKey] && !findDirectRoomKey(remoteId) &&
                chatWithPersonKey(inviter?.person) && chatCountWith(inviter.person) < MAX_CHATS_PER_PERSON) {
              openNow();
              continue;
            }

            // Both of us pressed Message before either invite landed, so there
            // are two keys for one conversation. Keys are random, so the lower
            // one is an answer both sides reach alone: whoever holds the other
            // drops it, and an unaccepted room has nothing in it to lose.
            const ours = findDirectRoomKey(remoteId);
            if (ours) {
              const oursRoom = savedData.rooms[ours];
              // Ours waits on an answer, and theirs is a chat with them this
              // device left, which they kept and offer back: theirs holds
              // everything said so far, so ours gives way. Going by the keys,
              // each side answered with its own and neither opened.
              const theirsWasLeft = !!oursRoom?.pendingAcceptance && !!savedData.leftRooms?.[msg.roomKey];
              // Ours waits on an answer, and theirs is a chat they already
              // have with this person: ours gives way and theirs opens, since
              // this person asked. Going by the keys, the two sent each other
              // their own without end.
              const theirsIsOpen = !!oursRoom?.pendingAcceptance && msg.open === true && !theirsWasLeft;
              if (!theirsWasLeft && !theirsIsOpen && (!oursRoom?.pendingAcceptance || ours < msg.roomKey)) {
                sendDMInvite(conn, ours, oursRoom, remoteId, fullId);
                continue;
              }
              dropRoomLocally(sdk, ours).catch(() => {});
              broadcastGlobal("room-left", { roomKey: ours });
              if (theirsIsOpen) {
                openNow();
                continue;
              }
            }
            if (!savedData.pendingDMs) savedData.pendingDMs = {};
            if (!savedData.pendingDMs[msg.roomKey]) {
              savedData.pendingDMs[msg.roomKey] = offer;
              persistData();
            }
            if (siblingFor(conn) && savedData.pendingDMs[msg.roomKey]?.fromKey === fullId) {
              acceptSiblingDM(msg.roomKey);
              continue;
            }
            broadcastGlobal("dm-invite", {
              roomKey: msg.roomKey, fromId: remoteId, fromUsername: fromName,
              fromAvatar, fromBio,
            });
            continue;
          }

          // Rooms another of this person's devices is in. Only from a peer that
          // proved it is one on this connection; anything else is dropped.
          if (msg.type === "link-rooms") {
            if (siblingFor(conn) && savedData.link && Array.isArray(msg.rooms)) {
              takeSiblingRooms(msg.rooms).catch((error) => {
                console.error(`[chat] Rooms from your other device: ${error.message}`);
              });
            }
            continue;
          }

          // What another of this person's devices has read. Only from one that
          // proved it is theirs on this connection, on a budget of its own.
          if (msg.type === LINK_READ_TYPE) {
            const sibling = siblingFor(conn);
            if (sibling && savedData.link && consumeReadRate(sibling)) {
              takeSiblingReads(conn, takeReadFrame(msg)).catch((error) => {
                console.error(`[chat] What your other device read: ${error.message}`);
              });
            }
            continue;
          }

          if (msg.type === "dm-accept") {
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey)) continue;
            const room = savedData.rooms[msg.roomKey];
            // From the device the chat is bound to, or another of that person's,
            // proven on its own connection.
            if (!fromPartner(room, conn, remoteId, fullId)) continue;
            // The name and picture the chat shows are the device's it is bound
            // to, not whichever of theirs answered.
            const bound = dmFromThem(room, remoteId, fullId);
            if (bound) {
              room.avatar = sanitizeAvatar(msg.fromAvatar);
              room.bio = clamp(msg.fromBio, MAX_BIO_LEN) || "";
            }
            room.pendingAcceptance = false;
            room.rejected = false;
            room.blockedByPeer = false;
            room.leftByPeer = false;
            delete room.leftAt;
            delete room.leftByName;
            room.backAt = Date.now();
            if (bound && !room.dmWithKey) room.dmWithKey = fullId;
            takePartnerTicket(room, msg.ticket);
            debouncePersist();
            offerRoomToSiblings(msg.roomKey);
            if (bound) learnChatPerson(peerForConnection(conn) || pendingPeers.get(conn));
            directChatsChanged();
            broadcastGlobal("dm-accepted", {
              roomKey: msg.roomKey, fromId: remoteId,
              fromUsername: bound ? clamp(msg.fromUsername, MAX_NAME_LEN) || remoteId : room.name,
              fromAvatar: room.avatar || null, fromBio: room.bio || "",
            });
            continue;
          }

          if (msg.type === "dm-blocked") {
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey)) continue;
            const room = savedData.rooms[msg.roomKey];
            // Another of their devices answers for them while a request waits.
            // A chat they took is closed only by the device it is bound to, not
            // by a device of theirs that was handed it later and turned it down.
            if (!dmFromThem(room, remoteId, fullId) && !(room?.pendingAcceptance && fromPartner(room, conn, remoteId, fullId))) continue;
            room.pendingAcceptance = false;
            room.blockedByPeer = true;
            mergeDirectChats();
            debouncePersist();
            broadcastGlobal("dm-blocked", { roomKey: msg.roomKey, fromId: remoteId });
            continue;
          }

          // A decline stays: the request is no longer sent each time they
          // connect, which made it come back after every restart. Asking
          // again (join-dm) sends it once more, as on the phone.
          if (msg.type === "dm-reject") {
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey)) continue;
            const room = savedData.rooms[msg.roomKey];
            if (!fromPartner(room, conn, remoteId, fullId)) continue;
            // From any of their devices, and only while a request waits. A
            // chat they took stays open, even turned down by the device it is
            // bound to: that was a request an older PeerChat kept beside it.
            if (!room.pendingAcceptance) {
              declineOffer(room, fullId);
              continue;
            }
            room.pendingAcceptance = false;
            room.rejected = true;
            mergeDirectChats();
            debouncePersist();
            broadcastGlobal("dm-rejected", {
              roomKey: msg.roomKey, fromId: remoteId,
              fromUsername: clamp(msg.fromUsername, MAX_NAME_LEN) || remoteId,
            });
            continue;
          }

          // Removed by whoever made the room. Nothing they send counts,
          // including a removal list of their own, so this sits above every
          // handler below.
          if (msg.roomKey && isValidRoomKey(msg.roomKey)) {
            const peerRecord = peerForConnection(conn);
            if (peerRecord && isPeerRemovedFromRoom(msg.roomKey, peerRecord)) continue;
          }

          // Where a room went when somebody was removed from it, from anyone
          // in it. Each move is checked against the creator key of the room it
          // leaves. See lib/room-move.js.
          if (msg.type === "room-moved") {
            if (!consumeControlRate(peer)) continue;
            if (!msg.roomKey || !Array.isArray(msg.moves)) continue;
            takeMoves(msg.roomKey, msg.moves, conn);
            continue;
          }

          // A room's current key, from somebody in it. Only a room whose key
          // carries the mark has a chain, so nobody can give an older room one.
          // Taken once, and passed on to anyone here who may not have it yet.
          if (msg.type === "room-chain") {
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey) || !roomRotates(msg.roomKey)) continue;
            const room = savedData.rooms[msg.roomKey];
            if (!room) continue;
            const { chain, taken } = takeKeyGift(room.chain, msg);
            if (!taken) continue;
            room.chain = chain;
            persistData();
            emitRoomUpdate(msg.roomKey);
            broadcastRoomChain(msg.roomKey, conn);
            continue;
          }

          // The removal list, from the creator and nobody else. It carries no
          // message id and no encrypted body, so a build that predates this
          // drops it at its first check rather than making anything of it.
          if (msg.type === "room-bans") {
            if (!consumeControlRate(peer)) continue;
            if (!msg.roomKey || !isValidRoomKey(msg.roomKey)) continue;
            const room = savedData.rooms[msg.roomKey];
            if (!room) continue;
            const held = normalizeSignedRemovals(room.bansSigned);
            const signed = normalizeSignedRemovals(msg.signed);
            const creatorKey = resolveCreatorKey(msg.roomKey, room.creatorKey);

            // Signed with the creator key, it counts from anyone, when it is
            // newer than the list here, and it goes on to everyone else in the
            // room. That is how a removal reaches people who never meet the
            // creator.
            if (signed.sig && checkSignedRemovals({ topic: wireTopic(msg.roomKey), creatorKey, bans: msg.bans, signed })) {
              if (signed.v <= held.v) continue;
              applyRoomBans(msg.roomKey, msg.bans);
              room.bansSigned = signed;
              persistData();
              emitRoomUpdate(msg.roomKey);
              broadcastRoomBans(msg.roomKey, conn);
              continue;
            }

            // Signed, but this device does not know who made the room yet, or
            // knows only what somebody announced, which a proof can replace:
            // kept, the newest only, and checked once it does. See
            // applyPendingBans.
            if (signed.sig && (!creatorKey || !creatorKeySettled(msg.roomKey, room))) {
              const pendingV = normalizeSignedRemovals(room.pendingBans?.signed).v;
              // The list held under an announced key may be a fake creator's,
              // at any version, and goes when a proof replaces that key.
              if ((creatorKey || signed.v > held.v) && signed.v > pendingV) {
                room.pendingBans = { bans: normalizeRoomBans(msg.bans), signed };
                debouncePersist();
              }
              continue;
            }

            // Unsigned, from an older build: only the creator's own connection.
            if (!isRoomCreatorConnection({
              roomKey: msg.roomKey,
              storedKey: room.creatorKey,
              connectionKey: fullId,
            })) continue;
            applyRoomBans(msg.roomKey, msg.bans);
            // No signature to pass on, and the version stays, so an older
            // signed list cannot undo this one.
            room.bansSigned = { v: held.v, sig: "" };
            persistData();
            emitRoomUpdate(msg.roomKey);
            continue;
          }

          if (msg.type === "room-meta") {
            if (!consumeControlRate(peer)) continue;
            const room = savedData.rooms[msg.roomKey];
            if (!room) continue;
            if (moderationIsKicked(remoteId, msg.roomKey)) continue;
            if (room.isDM) { emitRoomUpdate(msg.roomKey); continue; }

            const incomingName = clamp(msg.name, MAX_NAME_LEN);
            const currentIsPlaceholder = !room.name || room.name === msg.roomKey?.slice(0, 8) + "...";
            const incomingIsPlaceholder = !incomingName || incomingName === msg.roomKey?.slice(0, 8) + "...";

            let updated = false;

            // Once the creator's signed details are here, they are what the
            // room says, and nothing unsigned changes it. See lib/room-details.js.
            if (!normalizeRoomDetails(room.details)) {
              // Only accept name if ours is a placeholder AND incoming is real
              if (currentIsPlaceholder && !incomingIsPlaceholder) {
                room.name = incomingName;
                updated = true;
              }

              // Only fill bio/link/avatar/creator if currently missing - prevents spoofing
              if (msg.bio && !room.bio) { room.bio = clamp(msg.bio, MAX_BIO_LEN); updated = true; }
              if (msg.link && !room.link) { room.link = clamp(msg.link, MAX_LINK_LEN) || ""; updated = true; }
              if (msg.avatar && !room.avatar) {
                room.avatar = sanitizeAvatar(msg.avatar);
                if (room.avatar) updated = true;
              }
            }
            // The room cannot have been created after the first person in it,
            // so the earliest anyone reports wins. Without this every device
            // showed the day it joined.
            const earliestCreatedAt = earliestRoomCreatedAt(room.createdAt, msg.createdAt);
            if (earliestCreatedAt && earliestCreatedAt !== room.createdAt) {
              room.createdAt = earliestCreatedAt;
              updated = true;
            }
            if (msg.createdBy && !room.createdBy) { room.createdBy = clamp(msg.createdBy, MAX_SENDER_LEN); updated = true; }
            const heldCreator = resolveCreatorKey(msg.roomKey, room.creatorKey);
            // From anyone, with the secret that made the room's key out of the
            // creator's, even in place of a key that was only announced. See
            // lib/room-move.js.
            if (takeCreatorProof(msg.roomKey, room, msg.creatorKey, msg.creatorProof)) updated = true;
            // Otherwise only from the creator, and only once. The connection is
            // what proves it: whoever announces has to be the key they announce.
            if (acceptsCreatorKey({
              roomKey: msg.roomKey,
              storedKey: room.creatorKey,
              createdBy: room.createdBy,
              announcedKey: msg.creatorKey,
              connectionKey: fullId,
            })) {
              room.creatorKey = normalizeCreatorKey(msg.creatorKey);
              updated = true;
            }
            // Learned, or put in place of one only announced: what waited for
            // it is checked, and it goes on through the room.
            if (resolveCreatorKey(msg.roomKey, room.creatorKey) !== heldCreator) {
              if (creatorKeyChanged(msg.roomKey, conn)) updated = true;
            }
            // Who made it, by name, only from them. Anyone else could name
            // anybody, and the first to say used to be kept.
            if (msg.createdByName && !room.createdByName && fullId === resolveCreatorKey(msg.roomKey, room.creatorKey)) {
              room.createdByName = clamp(msg.createdByName, 50);
              updated = true;
            }

            if (msg.details && takeRoomDetails(msg.roomKey, room, msg.details, msg.avatar)) {
              updated = true;
              // On to everyone else in the room, as they came.
              broadcastRoomMeta(msg.roomKey, conn);
            } else if (msg.moderation && !room.isHost && !normalizeRoomDetails(room.details) && isRoomCreatorConnection({
              roomKey: msg.roomKey,
              storedKey: room.creatorKey,
              connectionKey: fullId,
            })) {
              // Unsigned, as an older creator sends them, the room's settings
              // count only from the creator's own connection. `room.isHost` is
              // about us, not the sender.
              const next = sanitizeRoomModeration(msg.moderation, msg.roomKey);
              if (JSON.stringify(next) !== JSON.stringify(room.moderation)) {
                room.moderation = next;
                updated = true;
              }
            }

            if (updated) {
              debouncePersist();
              emitRoomUpdate(msg.roomKey);
            }
            continue;
          }

          if (msg.type === "request-room-meta") {
            if (!consumeControlRate(peer)) continue;
            if (msg.roomKey && moderationIsKicked(remoteId, msg.roomKey)) continue;
            if (msg.roomKey && savedData.rooms[msg.roomKey]) {
              sendRoomMeta(conn, msg.roomKey);
            }
            continue;
          }

          if (msg.type === "leave") {
            if (msg.roomKey && msg.peerId) {
              // Only about the device it came from, as the phone takes it.
              // Taken from anyone, somebody in a room could make somebody else
              // look as though they had left.
              if (normPeerId(msg.peerId) !== normPeerId(remoteId)) continue;
              if (moderationIsKicked(remoteId, msg.roomKey)) continue;
              const room = savedData.rooms[msg.roomKey];
              // A direct chat. Only the two people in it and their own devices
              // hold its key, and this came from a device that proved it, so
              // it is the other person: the chat says so and takes no more
              // messages until they come back. Another of this person's own
              // devices leaving it means this person left it.
              if (room?.isDM && room.dmWith) {
                const at = Math.min(Number.isSafeInteger(msg.ts) ? msg.ts : Date.now(), Date.now());
                if (isOwnSender(remoteId)) {
                  // That chat alone: a device that leaves a chat shown with
                  // others leaves each of them, and one of an earlier PeerChat,
                  // which showed them apart, may have left only the empty one.
                  if (!isOwnSender(room.dmWith) && at > (room.joinedAt || room.createdAt || 0)) {
                    leaveOneRoom(chatSdk, msg.roomKey)
                      .then(() => mergeDirectChats())
                      .catch(() => {});
                    broadcastGlobal("room-left", { roomKey: msg.roomKey });
                  }
                  continue;
                }
                // From before they came back, or before this person asked them
                // again: old news, which one of their devices that left with
                // them sends to every device it meets for a while. One already
                // taken is said once.
                if (at < (room.backAt || 0) || (room.leftByPeer && (room.leftAt || 0) >= at)) continue;
                const named = clamp(msg.username, 50);
                room.leftByPeer = true;
                room.leftAt = at;
                room.leftByName = (named && named !== msg.peerId ? named : "") ||
                  savedData.peerProfiles?.[msg.peerId]?.username || room.name || "";
                debouncePersist();
                broadcastGlobal("dm-left", { roomKey: msg.roomKey, fromId: remoteId, username: room.leftByName });
                mergeDirectChats();
              }
              const realName = (name) => (name && name !== msg.peerId ? name : "");
              const leaveName = realName(clamp(msg.username, 50)) ||
                realName(room?.members?.[msg.peerId]?.username) ||
                realName(savedData.peerProfiles?.[msg.peerId]?.username);
              if (room?.members?.[msg.peerId]) {
                delete room.members[msg.peerId];
              }
              const sysId = msg.id || `${wireTopic(msg.roomKey)}-${msg.peerId}-left-${msg.ts || Date.now()}`;
              if (leaveName && roomFeeds[msg.roomKey] && trackId(sysId)) {
                appendToFeed(msg.roomKey, { id: sysId, type: "system", text: `${leaveName} left`, ts: msg.ts || Date.now() }).catch(() => {});
              }
              debouncePersist();
              broadcastGlobal("member-leave", {
                roomKey: msg.roomKey, peerId: msg.peerId,
                username: leaveName,
              });
            }
            continue;
          }

          if (msg.type === "members-list") {
            if (!msg.roomKey || !savedData.rooms[msg.roomKey]) continue;
            if (moderationIsKicked(remoteId, msg.roomKey)) continue;
            if (!consumeControlRate(peer)) continue;
            const room = savedData.rooms[msg.roomKey];
            if (!room.members) room.members = {};
            const incoming = msg.members || {};
            let stored = Object.keys(room.members).length;
            let added = 0;
            // Only merge new member profiles, never blindly delete based on incomplete lists
            for (const [rawId, m] of Object.entries(incoming)) {
              const peerId = normPeerId(rawId);
              if (!/^[0-9a-f]{8}$/.test(peerId) || room.members[peerId]) continue;
              // Somebody removed is not in the room, so a list relayed by
              // anyone who has not heard yet cannot put them back into it.
              if (isPeerBannedFromRoom(room.bans, { peerId })) continue;
              const username = clamp(m?.username, 50);
              if (!username || username === peerId) continue;
              if (added >= MAX_SHARED_MEMBERS || stored >= MAX_STORED_MEMBERS) break;
              added++;
              stored++;
              // A name and a bio, which is all anyone else can vouch for. Their
              // picture comes from them when this device meets them, and when
              // they joined only ever from their own join. Kept from every list,
              // pictures and all, each desktop ended up holding the whole room.
              room.members[peerId] = { username, bio: clamp(m?.bio, MAX_BIO_LEN) };
            }
            debouncePersist();
            continue;
          }

          if (msg.type === "sync-done") {
            broadcastGlobal("sync-complete", {});
            continue;
          }

          // A message or reaction somebody passed on, in a wrapper an older
          // build drops. Only a signed one counts, and it is its author's.
          if (msg.type === "pass") {
            const inner = msg.m;
            if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue;
            // One this device asked for comes outside the budget for the ones
            // nobody asked for, once from each neighbour asked. It stops being
            // asked for only once a copy that checks out is kept, so a forged
            // answer does not end the asking. See passOn.
            const wanted = isMessageId(inner.id) ? wantedIds.get(inner.id) : null;
            const asked = !!wanted && wanted.sources.includes(peer) && !wanted.answered?.has(peer);
            if (!msg.roomKey || moderationIsKicked(remoteId, msg.roomKey) || (!asked && !consumePassRate(peer))) continue;
            if (asked) (wanted.answered ||= new Set()).add(peer);
            const passed = { ...inner, roomKey: msg.roomKey };
            if (inner.type === "reaction") receiveReaction(source, passed, "pass").catch(() => {});
            else if (inner.type === undefined) receiveChatMessage(source, passed, "pass").catch(() => {});
            continue;
          }

          // Ids a neighbour has, and ids a neighbour asks for. See passOn.
          if (msg.type === "have" || msg.type === "want") {
            if (!msg.roomKey || !Array.isArray(msg.ids) || moderationIsKicked(remoteId, msg.roomKey)) continue;
            if (msg.type === "have") takeHaves(peer, msg.roomKey, msg.ids);
            else answerWants(peer, msg.roomKey, msg.ids);
            continue;
          }

          if (msg.type === "sync-reaction" || msg.type === "reaction") {
            if (!msg.roomKey || moderationIsKicked(remoteId, msg.roomKey)) continue;
            receiveReaction(source, msg, msg.type === "sync-reaction" ? "sync" : "live").catch(() => {});
            continue;
          }

          // Somebody else's history carries the joins and leaves they saw. Taken
          // in and sent on again, every join in a room ended up on every
          // desktop, a line each. A device notes the joins and leaves it sees
          // itself, as the phone always has. An older build still sends these.
          if (msg.type === "sync-system") continue;

          if (!msg.roomKey || moderationIsKicked(remoteId, msg.roomKey)) continue;
          receiveChatMessage(source, msg, msg.type === "sync" ? "sync" : "live")
            .catch((e) => console.error("[chat] Peer msg error:", e.message));
        } catch {}
      }
    }

    conn.on("close", () => {
      deactivatePeer();
    });
  }

  // Install the connection listeners before joining. A discovered LAN peer can
  // connect immediately, especially when both instances run on the same host.
  for (const [roomKey, room] of Object.entries(savedData.rooms)) {
    // Passed through on the way along a line of moves: only a record.
    if (room.passedThrough) continue;
    // Moved over two weeks ago: not joined, and its history still shows with
    // the room it went to.
    if (movedLongAgo(room)) {
      openFeed(sdk, roomKey).catch((error) => {
        console.error(`[chat] History of ${roomKey.slice(0, 8)}: ${error.message}`);
      });
      continue;
    }
    if (room.movedTo) keepMovedRoomFor(roomKey);
    joinRoom(sdk, roomKey).catch((error) => {
      console.error(`[chat] Auto-join ${roomKey.slice(0, 8)}: ${error.message}`);
    });
  }
  joinFarewells(sdk);
  // And a request kept beside such a chat opens into it.
  acceptRequestsFromChattedPersons();
  setInterval(() => endOldFarewells(), 60 * 60_000).unref?.();
}

// A room's messages as a page reads them, with those of the rooms it moved from
// before its own, and of the direct chats with the same person shown in it. A
// message from another room keeps that room's key, which is what opens its
// files. Each room's from before this device joined it is left out, as always.
async function roomHistory(roomKey) {
  const messages = [];
  const chain = [...roomsBefore(roomKey), ...mergedRooms(roomKey), roomKey];
  for (const key of chain) {
    const feed = await liveFeed(key);
    const room = savedData.rooms[key];
    if (!feed) continue;
    const joinedAt = (room && !room.isHost && room.joinedAt) ? room.joinedAt : 0;
    for (let i = 0; i < feed.length; i++) {
      try {
        const msg = feedEntryToMsg(await feed.get(i), key);
        if (joinedAt && msg.timestamp && msg.timestamp < joinedAt) continue;
        if (msg.type === "reaction" && !isReactionValue(msg.emoji)) continue;
        if (key !== roomKey && msg.type !== "system" && msg.type !== "reaction") msg.roomKey = key;
        messages.push(msg);
      } catch {}
    }
  }
  return messages;
}

// A stored message as a search reads it: its words and file details, opened
// here. The preview card is left out, and so is the copy a new message keeps
// for the room to show, which is not the search's to take.
function searchableEntry(entry, roomKey) {
  if (!entry || entry.type) return null;
  if (!(entry.ct && entry.iv && entry.tag)) {
    return { id: entry.id, sender: entry.sender, senderName: entry.sn || entry.sender, message: entry.message, timestamp: entry.timestamp || entry.ts };
  }
  const payload = decodeMessagePayload(decryptMsg(entry.ct, entry.iv, entry.tag, roomKey, entry.e));
  const file = payload.fileName ? payload : entry;
  return {
    id: entry.id, sender: entry.sender, senderName: entry.sn || entry.sender,
    message: payload.text, timestamp: entry.ts,
    ...(file.fileName && { fileName: file.fileName }),
    ...(file.fileEnc === true && { fileEnc: true }),
  };
}

// Every chat searched at once, from the chat list. Only what this device keeps
// is read, so a search goes to nobody. Each chat's newest entries are read,
// the most recently active chats first, with a limit in all, and the newest
// matches come back. A room that moved is searched with the rooms it moved
// from, and each message from before this device joined is left out, as the
// chat itself leaves it out. See lib/message-search.js.
async function searchHistory(query) {
  const matcher = queryMatcher(query);
  if (!matcher) return [];
  const lastActive = (room) => room.lastMessage?.timestamp || room.createdAt || 0;
  const rooms = Object.entries(savedData.rooms)
    .filter(([, room]) => !room.movedTo && !room.mergedInto)
    .sort(([, a], [, b]) => lastActive(b) - lastActive(a));
  let budget = SEARCH_SCAN_TOTAL;
  let hits = [];
  for (const [roomKey] of rooms) {
    if (budget <= 0) break;
    let left = Math.min(SEARCH_SCAN_PER_ROOM, budget);
    for (const key of [roomKey, ...mergedRooms(roomKey), ...roomsBefore(roomKey).reverse()]) {
      const feed = roomFeeds[key];
      const room = savedData.rooms[key];
      if (!feed) continue;
      const joinedAt = room && !room.isHost && room.joinedAt ? room.joinedAt : 0;
      for (let i = feed.length - 1; i >= 0 && left > 0; i--) {
        left--;
        budget--;
        let msg = null;
        try { msg = searchableEntry(await feed.get(i, { wait: false }), key); } catch {}
        if (!msg || (joinedAt && msg.timestamp && msg.timestamp < joinedAt)) continue;
        const hit = searchHit(msg, matcher);
        if (hit) hits.push({ ...hit, roomKey });
      }
    }
    if (hits.length > 200) hits = newestHits(hits);
  }
  return newestHits(hits);
}

function respond(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// The id a PeerChat page sends with its message stream and with the chat it
// shows, made once per page load. Anything else counts as no page, as from a
// page older than this.
function pageIdOf(urlObj) {
  const page = urlObj.searchParams.get("page");
  return page && /^[0-9a-f]{32}$/.test(page) ? page : null;
}

// The chat on screen changes. The one being left was read up to now, not only
// up to when it was opened, so its New Messages line goes after what was on
// screen.
function showRoom(next, page) {
  const leaving = activeRoom && activeRoom !== next ? savedData.rooms[activeRoom] : null;
  if (leaving) leaving.lastReadTs = Date.now();
  activeRoom = next;
  activePage = next ? page : null;
  const room = activeRoom ? savedData.rooms[activeRoom] : null;
  if (room) { room.unreadCount = 0; room.unreadMentions = 0; }
  if (room || leaving) persistData();
}

// A page's last stream ended, as when its tab was closed. A chat it had on
// screen is not any more, and what comes in counts as unread. A page that is
// still there opens its stream again and says which chat it shows.
function pageStreamEnded(page) {
  const open = (pageStreams.get(page) || 1) - 1;
  if (open > 0) {
    pageStreams.set(page, open);
    return;
  }
  pageStreams.delete(page);
  if (activePage === page) showRoom(null, null);
}

export async function handleChatRequest(req, sdk) {
  const urlObj = new URL(req.url);
  const action = urlObj.searchParams.get("action");
  const requested = urlObj.searchParams.get("roomKey");
  // A room that moved to a new key answers as the room it went to, so a page
  // still showing the old one carries on in the new one.
  const roomKey = requested && savedData.rooms[requested] ? finalRoomKey(requested) : requested;

  try {
    if (req.method === "POST") {
      if (action === "create-key") {
        const body = await req.json().catch(() => ({}));
        if (body.avatar != null && body.avatar !== "" && sanitizeAvatar(body.avatar) === null) {
          return respond(400, { error: "Invalid room image" });
        }
        // Marked, with a chain, so its keys rotate (lib/key-chain.js), and made
        // from this device's key, so anyone in the room can check who made it
        // (lib/room-move.js).
        const { roomKey: key, creatorProof } = localKey
          ? makeCreatorRoomKey(localKey)
          : { roomKey: makeRotatingRoomKey(), creatorProof: "" };
        savedData.rooms[key] = {
          chain: newKeyChain(),
          ...(creatorProof && { creatorProof }),
          roomKey: key, isHost: true,
          name: clamp(body.name, MAX_NAME_LEN) || "New Room",
          bio: clamp(body.bio, MAX_BIO_LEN),
          link: clamp(body.link, MAX_LINK_LEN) || "",
          avatar: sanitizeAvatar(body.avatar),
          createdAt: Date.now(),
          createdBy: localId,
          // The whole key, because the short creator id above is a label and a
          // removal has to be checked against something that cannot be ground
          // out. See lib/room-moderation.js.
          creatorKey: localKey,
          bans: [],
          createdByName: myName() || localId,
          isPinned: false, isMuted: false,
          unreadCount: 0, unreadMentions: 0,
          lastMessage: null, members: {},
          moderation: sanitizeRoomModeration(body.moderation),
        };
        // Signed from the start, so whoever joins takes them from anyone.
        signDetails(key);
        persistData();
        return respond(200, { roomKey: key });
      }

      if (action === "join-dm") {
        const body = await req.json().catch(() => ({}));
        // A link names the whole key. A member picked from a list, and an older
        // link, give only the peer id it starts with.
        const toKeyNorm = normalizeDeviceKey(body.toKey);
        const toId = toKeyNorm ? toKeyNorm.slice(0, 8) : clamp(body.toId, MAX_SENDER_LEN);
        const toUsername = clamp(body.toUsername, MAX_NAME_LEN) || toId;
        const toAvatar = sanitizeAvatar(body.toAvatar);
        const toBio = clamp(body.toBio, MAX_BIO_LEN);
        if (!toId) return respond(400, { error: "toId required" });
        const toIdNorm = normPeerId(toId);
        // A link names one device. Picked from a list, it may be another device
        // of someone you already talk to, and the chat you have is where they
        // are: found by the person their own connection proved, so messaging
        // their phone opens the chat you have with their desktop, and that
        // device is asked into it rather than sent a second request.
        let person = "";
        if (!findDirectRoomKey(toIdNorm) && !isPeerBlocked(toIdNorm)) {
          const key = toKeyNorm || soleKeyFor(peers, toIdNorm);
          person = personOfDevice(toIdNorm, key);
          const chat = chatWithPersonKey(person);
          if (chat) {
            for (const entry of peers) if (key && entry.fullId === key) inviteToChat(entry, chat);
            return respond(200, { roomKey: chat });
          }
        }
        // One conversation per person, found by who it is with. The key used to
        // be sha256 of the two peer ids, and those are public: anybody who knew
        // both could derive it, join the topic and read the whole conversation
        // along with its media. A room key is a secret, so it is minted like
        // any other room's and handed over on the connection instead.
        const dmRoomKey = findDirectRoomKey(toIdNorm) || makeRotatingRoomKey();
        if (isPeerBlocked(toIdNorm)) return respond(403, { error: "Unblock this person before messaging them." });
        const existing = savedData.rooms[dmRoomKey];
        if (toKeyNorm && existing?.dmWithKey && existing.dmWithKey !== toKeyNorm) {
          // Someone else whose key starts the same way. One conversation per
          // peer id is what the rest of PeerChat goes by, so this one is not
          // opened.
          return respond(409, { error: "You already message someone else with this id." });
        }
        if (toKeyNorm && existing && !existing.dmWithKey && existing.pendingAcceptance) {
          // A request that has gone to nobody yet goes to the key in the link.
          existing.dmWithKey = toKeyNorm;
          persistData();
        }
        // Asking again clears it. A block that could never be retried would
        // make the other side's unblock meaningless, and if they are still
        // blocking us the answer comes straight back.
        if (existing?.blockedByPeer || existing?.leftByPeer || existing?.rejected) {
          existing.blockedByPeer = false;
          existing.leftByPeer = false;
          existing.rejected = false;
          delete existing.leftAt;
          delete existing.leftByName;
          existing.backAt = Date.now();
          existing.pendingAcceptance = true;
          persistData();
        }
        if (!savedData.rooms[dmRoomKey]) {
          savedData.rooms[dmRoomKey] = {
            roomKey: dmRoomKey, isHost: false, isDM: true,
            dmWith: toIdNorm,
            ...(toKeyNorm && { dmWithKey: toKeyNorm }),
            // Who they are, when their device proved it: the request goes to
            // their other devices too, and any of them can answer it.
            ...(person && person !== ownPersonKey() && { dmPerson: person }),
            name: toUsername, bio: toBio || "", avatar: toAvatar || null,
            createdAt: Date.now(),
            createdBy: localId,
            createdByName: myName() || localId,
            isPinned: false, isMuted: false,
            unreadCount: 0, unreadMentions: 0,
            lastMessage: null, members: {},
            pendingAcceptance: true,
            ...(roomRotates(dmRoomKey) && { chain: newKeyChain() }),
          };
          persistData();
        }
        await joinRoom(sdk, dmRoomKey).catch(() => {});
        // To the key a link named, or else the one key behind that short id,
        // bound from here on. With nobody there yet, or two keys sharing it, it
        // waits: the invite goes out when they connect, if they are then the
        // only one.
        const room = savedData.rooms[dmRoomKey];
        const toKey = room.dmWithKey || soleKeyFor(peers, toIdNorm);
        if (toKey) {
          if (!room.dmWithKey) {
            room.dmWithKey = toKey;
            persistData();
          }
          relayToKey(toKey, dmInviteFrame(dmRoomKey, room));
        }
        // Shown with any other chat with the same person, which is the one
        // the page opens. See mergeDirectChats.
        mergeDirectChats();
        reachPersonDevices();
        return respond(200, { roomKey: finalRoomKey(dmRoomKey) });
      }

      if (action === "block-peer") {
        const body = await req.json().catch(() => ({}));
        const peerId = normPeerId(body.peerId);
        if (!peerId) return respond(400, { error: "peerId required" });
        if (peerId === normPeerId(localId)) return respond(400, { error: "You cannot block yourself." });

        if (!savedData.blockedPeers) savedData.blockedPeers = {};
        const existing = savedData.blockedPeers[peerId];
        // Not one of your own devices: that is not somebody else.
        const found = personOf(peerId) || existing?.person || "";
        const person = found && found !== ownPersonKey() ? found : "";
        savedData.blockedPeers[peerId] = {
          peerId,
          username: clamp(body.username, MAX_NAME_LEN) || existing?.username || peerId,
          blockedAt: existing?.blockedAt ?? Date.now(),
          ...(person && { person }),
        };
        const ids = Object.keys(savedData.blockedPeers);
        while (ids.length > MAX_BLOCKED_PEERS) delete savedData.blockedPeers[ids.shift()];

        // Drop any request they already had waiting, from any of their devices.
        if (savedData.pendingDMs) {
          for (const [key, pending] of Object.entries(savedData.pendingDMs)) {
            if (normPeerId(pending.fromId) === peerId || (person && personOf(pending.fromId) === person)) delete savedData.pendingDMs[key];
          }
        }
        persistData();
        return respond(200, { blockedPeers: listBlockedPeers(), pendingDMs: savedData.pendingDMs || {} });
      }

      if (action === "remove-room-member") {
        const body = await req.json().catch(() => ({}));
        const rk = body.roomKey && savedData.rooms[body.roomKey] ? finalRoomKey(body.roomKey) : body.roomKey;
        if (!rk || !isValidRoomKey(rk)) return respond(400, { error: "Invalid room key" });
        const room = savedData.rooms[rk];
        if (!room) return respond(404, { error: "Room not found" });
        if (room.isDM) return respond(400, { error: "There is nobody to remove from a direct message." });
        if (!isRoomCreator(rk)) {
          return respond(403, { error: "Only the person who made this room can remove people from it." });
        }

        const peerId = normPeerId(body.peerId);
        if (!peerId) return respond(400, { error: "peerId required" });
        if (peerId === normPeerId(localId)) {
          return respond(400, { error: "You cannot remove yourself from your own room." });
        }

        // Every one of the person's devices goes, not only the one picked: each
        // device is a member of its own, and removing one left the rest in the
        // room. A device is theirs only by the person key its own profile
        // proved (lib/person-proof.js). One of this person's own devices is not
        // them leaving their room, so only that one goes.
        const person = personOf(peerId);
        const everyDevice = Boolean(person) && person !== ownPersonKey();
        const ids = everyDevice ? [peerId, ...devicesOfPerson(person).filter((id) => id !== peerId)] : [peerId];
        if (everyDevice) rememberRemovedPerson(room, person);
        // And the room moves to a new key, which nobody removed hears. See
        // lib/room-move.js.
        const movedTo = removeFromRoom(rk, ids);
        return respond(200, { bans: room.bans, removed: ids, ...(movedTo && { movedTo }) });
      }

      if (action === "restore-room-member") {
        const body = await req.json().catch(() => ({}));
        const rk = body.roomKey && savedData.rooms[body.roomKey] ? finalRoomKey(body.roomKey) : body.roomKey;
        if (!rk || !isValidRoomKey(rk)) return respond(400, { error: "Invalid room key" });
        const room = savedData.rooms[rk];
        if (!room) return respond(404, { error: "Room not found" });
        if (!isRoomCreator(rk)) {
          return respond(403, { error: "Only the person who made this room can let people back in." });
        }

        // Back in, with every one of their devices, as they went.
        const restoredId = normPeerId(body.peerId);
        const person = personOf(restoredId);
        const ids = new Set([restoredId, ...(person ? devicesOfPerson(person) : [])]);
        for (const id of ids) room.bans = removeRoomBan(room.bans, id);
        if (person && Array.isArray(room.removedPersons)) {
          room.removedPersons = room.removedPersons.filter((removed) => removed !== person);
        }
        unsignRemovals(room);
        broadcastRoomBans(rk);
        persistData();
        emitRoomUpdate(rk);
        return respond(200, { bans: room.bans });
      }

      if (action === "unblock-peer") {
        const body = await req.json().catch(() => ({}));
        const peerId = normPeerId(body.peerId);
        if (!peerId || !savedData.blockedPeers?.[peerId]) {
          return respond(404, { error: "That person is not blocked." });
        }
        delete savedData.blockedPeers[peerId];
        persistData();
        return respond(200, { blockedPeers: listBlockedPeers() });
      }

      if (action === "accept-dm") {
        const body = await req.json().catch(() => ({}));
        const dmRoomKey = body.roomKey;
        if (!dmRoomKey || !isValidRoomKey(dmRoomKey)) return respond(400, { error: "Invalid room key" });
        if (!savedData.pendingDMs?.[dmRoomKey]) return respond(404, { error: "No pending DM invite" });
        await acceptPendingDM(sdk, dmRoomKey);
        // The chat it shows in, which may be one already open with them.
        return respond(200, { roomKey: finalRoomKey(dmRoomKey) });
      }

      if (action === "reject-dm") {
        const body = await req.json().catch(() => ({}));
        const dmRoomKey = body.roomKey;
        if (!dmRoomKey || !isValidRoomKey(dmRoomKey)) return respond(400, { error: "Invalid room key" });
        if (!savedData.pendingDMs) savedData.pendingDMs = {};
        const pending = savedData.pendingDMs[dmRoomKey];
        if (!pending) return respond(404, { error: "No pending DM invite" });
        const peerNorm = normPeerId(pending.fromId);
        delete savedData.pendingDMs[dmRoomKey];
        persistData();
        const rejectMsg = JSON.stringify({
          type: "dm-reject", roomKey: dmRoomKey,
          fromId: localId, fromUsername: myName() || localId,
        }) + "\n";
        relayToKey(pending.fromKey || soleKeyFor(peers, peerNorm), rejectMsg);
        return respond(200, { ok: true });
      }

      if (action === "join") {
        // An invite can say who made the room (lib/invite.js). A room here
        // already takes that first: a proof in it can undo a move the room
        // followed, which changes the room it is joined under.
        const body = await req.json().catch(() => ({}));
        const invite = parseRoomInvite(typeof body?.invite === "string" ? body.invite : "", checkCreatorProof);
        const named = invite.roomKey && invite.roomKey === requested ? invite : null;
        if (named && savedData.rooms[requested]) takeInviteCreator(requested, named);
        const roomKey = requested && savedData.rooms[requested] ? finalRoomKey(requested) : requested;
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        const isNew = !savedData.rooms[roomKey];
        if (isNew) {
          savedData.rooms[roomKey] = {
            roomKey, isHost: false,
            name: roomKey.slice(0, 8) + "...",
            bio: "", createdAt: Date.now(),
            // Joined as of now, before the swarm is asked. The creator's room
            // details can land mid-join and move createdAt back to when the
            // room was made, and a join time filled in from that dated this
            // device's join to then.
            joinedAt: Date.now(),
            createdBy: "", createdByName: "",
            isPinned: false, isMuted: false,
            unreadCount: 0, unreadMentions: 0,
            lastMessage: null, members: {},
            // Filters stay on until the host's room-meta arrives with the real
            // settings. Starting permissive would leak content the host chose
            // to filter during the window before meta lands.
            moderation: { ...DEFAULT_ROOM_MODERATION },
            // Learned from the invite or from the room, never assumed.
            creatorKey: "",
            bans: [],
          };
          if (named) takeInviteCreator(roomKey, named);
          persistData();
        }
        clearRoomLeft(roomKey);
        await joinRoom(sdk, roomKey);

        const room = savedData.rooms[roomKey];
        if (room && !room.joinedAt) { room.joinedAt = Date.now(); debouncePersist(); }
        announceRoomJoin(roomKey);
        offerRoomToSiblings(roomKey);

        if (isNew) {
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 500));
            if (savedData.rooms[roomKey]?.name !== roomKey.slice(0, 8) + "...") break;
          }
          if (savedData.rooms[roomKey]) emitRoomUpdate(roomKey);
        }

        return respond(200, { message: "Joined", identity: localId, room });
      }

      if (action === "react") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        if (!await liveFeed(roomKey)) return respond(404, { error: "Room not found" });
        const body = await req.json();
        if (!body.msgId) return respond(400, { error: "Missing msgId" });
        const emoji = body.emoji ?? "";
        if (!isReactionValue(emoji)) return respond(400, { error: "A reaction is one emoji" });
        const id = randomBytes(16).toString("hex");
        if (!trackId(id)) return respond(200, { ok: true });
        const entry = {
          type: "reaction", id, msgId: clamp(body.msgId, 64), emoji,
          sender: localId, sn: myName() || localId, ts: Date.now(),
        };
        // In the room its message is in. See roomOfMessage.
        const reactRoom = await roomOfMessage(roomKey, entry.msgId);
        // Signed like a message, so it can go on through anyone.
        Object.assign(entry, signReaction({
          topic: wireTopic(reactRoom), id, ts: entry.ts, msgId: entry.msgId, emoji: entry.emoji, sn: entry.sn,
        }, signingKeys) || {});
        await appendToFeed(reactRoom, entry);
        relayToRoom(reactRoom, JSON.stringify({ ...entry, roomKey: reactRoom }) + "\n");
        return respond(200, { ok: true });
      }

      if (action === "send") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        if (!await liveFeed(roomKey)) return respond(404, { error: "Room not found" });
        if (!checkRate(roomKey)) return respond(429, { error: "Rate limited" });

        const body = await req.json();
        const message = clamp(body.message, MAX_MSG_LEN);
        if (!message) return respond(400, { error: "Empty message" });

        const _sendRoom = savedData.rooms[roomKey];
        const _sendRoomMod = roomModerationFor(roomKey);

        // A block closes the conversation both ways, so neither side can send.
        if (_sendRoom?.isDM && _sendRoom.blockedByPeer) {
          return respond(403, { error: "This person blocked your direct messages." });
        }
        if (_sendRoom?.isDM && _sendRoom.leftByPeer) {
          return respond(403, { error: "This person left the chat." });
        }
        if (_sendRoom?.isDM && _sendRoom.rejected) {
          return respond(403, { error: "This person declined your message request." });
        }
        if (_sendRoom?.isDM && isPeerBlocked(_sendRoom.dmWith)) {
          return respond(403, { error: "Unblock this person before messaging them." });
        }

        const modResult = moderationCheck(localId, roomKey, message, undefined, {
          allowKick: false,
          checkSpam: false,
          roomModeration: _sendRoomMod,
        });

        if (!modResult.allowed) {
          return respond(403, {
            error: `Message blocked: ${modResult.reason}`,
            moderation: true,
            action: modResult.action,
            blockedUntil: modResult.blockedUntil,
            remainingMs: modResult.remainingMs,
          });
        }
        const id = randomBytes(16).toString("hex");
        if (!trackId(id)) return respond(200, { message: "Duplicate" });

        let preview = null;
        if (savedData.profile?.linkPreview !== false) {
          const previewUrl = extractFirstHttpUrl(message);
          if (previewUrl && !moderationCheckContent(previewUrl, _sendRoomMod).flagged) {
            try {
              const resolved = await resolveLinkPreview(previewUrl, { timeoutMs: 1500 });
              const previewText = `${resolved?.title || ""} ${resolved?.description || ""}`;
              if (resolved && !moderationCheckContent(previewText, _sendRoomMod).flagged) {
                preview = sanitizePreview(resolved);
              }
            } catch {
              // Preview metadata is optional; a fetch failure never blocks the message.
            }
          }
        }

        const replyTo = body.replyTo ? {
          id: clamp(body.replyTo.id, 64),
          sender: clamp(body.replyTo.sender, MAX_SENDER_LEN),
          sn: clamp(body.replyTo.sn, 50),
          text: clamp(body.replyTo.text, 200),
        } : null;
        let fileName = null;
        let fileSize = null;
        if (body.fileName != null && String(body.fileName).trim() !== "") {
          fileName = clamp(String(body.fileName), MAX_FILE_NAME_LEN);
        }
        if (typeof body.fileSize === "number" && Number.isFinite(body.fileSize) && body.fileSize >= 0) {
          fileSize = Math.floor(body.fileSize);
        }
        const fileEnc = body.fileEnc === true && !!fileName;
        // Sent on from another chat: shown as forwarded on every side. A build
        // without this shows it as an ordinary message.
        const forwarded = body.forwarded === true;
        // A file in a room with a chain is sealed with its own key, which goes
        // inside the sealed message. See lib/key-chain.js.
        const fileKey = body.fileEnc === true && roomChainFor(roomKey) &&
          typeof body.fileKey === "string" && /^[0-9a-f]{64}$/.test(body.fileKey) ? body.fileKey : "";
        // A direct chat's message goes where the other person's devices online
        // are (see liveDirectRoom). A file sealed with the chat's own key stays
        // in it: that key never goes in another chat.
        const sendRoom = fileEnc && !fileKey ? roomKey : liveDirectRoom(roomKey);
        // A room whose keys rotate keeps the reply and the file's name and size
        // inside the sealed body. Any other room keeps them next to it, where an
        // older build looks for them.
        const details = {
          ...(replyTo && { replyTo }),
          ...(fileName && { fileName }),
          ...(fileSize != null && fileName && { fileSize }),
          ...(fileEnc && { fileEnc: true }),
        };
        const sealsDetails = roomRotates(sendRoom);
        const outside = sealsDetails ? {} : details;
        const payload = encodeMessagePayload(message, preview, fileKey, sealsDetails && details);
        const { ct, iv, tag, e } = encryptMsg(payload, sendRoom);
        const ts = Date.now();
        const sn = myName() || localId;
        // Signed, so it can go on through anyone and still prove who wrote it.
        // See lib/message-signature.js.
        const signed = signMessage(
          { topic: wireTopic(sendRoom), id, ts, e, sn, ...outside, fwd: forwarded },
          { ct, iv, tag },
          signingKeys,
        );
        const entry = {
          id, sender: localId, sn, ct, iv, tag, ts,
          ...(e !== undefined && { e }),
          ...outside,
          ...(forwarded && { fwd: true }),
          ...(signed || {}),
        };

        cacheDecryptedMessage(sendRoom, id, payload);
        await appendToFeed(sendRoom, entry);
        relayToRoom(sendRoom, JSON.stringify({ ...entry, roomKey: sendRoom }) + "\n");
        return respond(200, {
          message: "Sent",
          sent: {
            id, sender: localId, senderName: sn, message, timestamp: ts, replyTo: replyTo || null, roomKey,
            ...(preview && { preview }),
            ...(fileKey && { fileKey }),
            ...(fileName && { fileName }),
            ...(fileSize != null && { fileSize }),
            ...(fileEnc && { fileEnc: true }),
            ...(forwarded && { forwarded: true }),
          },
        });
      }

      if (action === "save-profile") {
        const body = await req.json();
        if (body.avatar != null && body.avatar !== "" && sanitizeAvatar(body.avatar) === null) {
          return respond(400, { error: "Invalid profile image" });
        }
        const parsedName = parseProfileUsername(body.username ?? "");
        if (parsedName === null) {
          return respond(400, { error: "Username may only contain letters, numbers, and spaces (max 50 characters)." });
        }
        const nextUsername = parsedName || savedData.profile?.username || "";
        if (!nextUsername) {
          return respond(400, { error: "Username required." });
        }
        const nextAvatar = body.avatar !== undefined
          ? sanitizeAvatar(body.avatar)
          : savedData.profile?.avatar || null;
        const nextBio = clamp(body.bio, MAX_BIO_LEN);
        // When the name, bio or picture were set, so the person's other devices
        // take the newest. Toggling a setting leaves it alone, or a device that
        // missed a rename would send the old name back as the newest.
        const profileChanged = nextUsername !== savedData.profile?.username ||
          nextBio !== (savedData.profile?.bio || "") ||
          (nextAvatar || null) !== (savedData.profile?.avatar || null);
        savedData.profile = {
          username: nextUsername,
          bio: nextBio,
          avatar: nextAvatar,
          at: profileChanged ? Date.now() : (savedData.profile?.at || 0),
          createdAt: savedData.profile?.createdAt || Date.now(),
          notifications: body.notifications !== undefined ? !!body.notifications : (savedData.profile?.notifications ?? true),
          linkPreview: body.linkPreview !== undefined ? !!body.linkPreview : (savedData.profile?.linkPreview ?? true),
          sounds: body.sounds !== undefined ? !!body.sounds : (savedData.profile?.sounds ?? true),
        };
        savedData.peerProfiles[localId] = {
          username: myName(),
          bio: savedData.profile.bio || "",
          avatar: savedData.profile.avatar || null,
          updatedAt: Date.now(),
        };
        for (const room of Object.values(savedData.rooms)) {
          if (room.isHost && room.createdBy === localId) {
            room.createdByName = myName() || localId;
          }
        }
        persistData();

        for (const p of peers) {
          if (!p.conn.destroyed) shareProfile(p.conn, p.rooms);
        }
        for (const rk of joinedRooms) announceRoomJoin(rk);
        broadcastGlobal("profile-update", {
          peerId: localId,
          username: myName(),
          bio: savedData.profile.bio || "",
          avatar: savedData.profile.avatar || null,
        });

        return respond(200, {
          ok: true,
          profile: { ...savedData.profile, id: localId, device: savedData.device?.label || "", displayName: myName() },
        });
      }

      if (action === "update-room") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        const room = savedData.rooms[roomKey];
        if (!room) return respond(404, { error: "Room not found" });
        const body = await req.json();
        // A room's details are its creator's to change, and the change goes to
        // everyone in it, signed. See lib/room-details.js.
        if (["name", "bio", "link", "avatar", "moderation"].some((field) => body[field] !== undefined)) {
          if (room.isDM) return respond(400, { error: "A direct message has no room details to change." });
          if (!isRoomCreator(roomKey)) {
            return respond(403, { error: "Only the person who made this room can change it." });
          }
          if (body.avatar != null && body.avatar !== "" && sanitizeAvatar(body.avatar) === null) {
            return respond(400, { error: "Invalid room image" });
          }
          if (body.name !== undefined) room.name = clamp(body.name, MAX_NAME_LEN) || room.name;
          if (body.bio !== undefined) room.bio = clamp(body.bio, MAX_BIO_LEN);
          if (body.link !== undefined) room.link = clamp(body.link, MAX_LINK_LEN) || "";
          if (body.avatar !== undefined) room.avatar = sanitizeAvatar(body.avatar);
          if (body.moderation !== undefined) room.moderation = sanitizeRoomModeration(body.moderation, roomKey);
          signDetails(roomKey);
          broadcastRoomMeta(roomKey);
        }
        if (body.isPinned !== undefined) room.isPinned = !!body.isPinned;
        if (body.isMuted !== undefined) room.isMuted = !!body.isMuted;
        persistData();
        emitRoomUpdate(roomKey);
        return respond(200, { ok: true });
      }

      if (action === "delete-room") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        await leaveRoomEverywhere(sdk, roomKey);
        return respond(200, { ok: true });
      }

      if (action === "mark-read") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        const room = savedData.rooms[roomKey];
        if (room) {
          room.unreadCount = 0;
          room.unreadMentions = 0;
          room.lastReadTs = Date.now();
          // Read up to its newest message, here and on the person's other
          // devices.
          readTo(roomKey, newestIn(room));
          persistData();
        }
        return respond(200, { ok: true });
      }

      if (action === "set-active") {
        const next = roomKey && isValidRoomKey(roomKey) ? roomKey : null;
        const page = pageIdOf(urlObj);
        // A page that hides its chat lets go only of its own: another tab may
        // have put a chat on screen since.
        if (!next && page && activePage && activePage !== page) return respond(200, { ok: true });
        showRoom(next, page);
        return respond(200, { ok: true });
      }

      if (action === "request-meta") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });

        // Ensure the room exists locally before broadcasting (prevents spam amplification)
        if (!savedData.rooms[roomKey]) return respond(403, { error: "Not a member of this room" });

        const requestMsg = JSON.stringify({
          type: "request-room-meta", roomKey
        }) + "\n";
        relayToRoom(roomKey, requestMsg);
        return respond(200, { ok: true });
      }

      // The chat list's search, over the history kept here. See searchHistory.
      // The words come in the body: PeerSky notes each address it is asked
      // for in its log, and what somebody searches their chats for stays out.
      if (action === "search-messages") {
        const body = await req.json().catch(() => ({}));
        const query = searchQuery(body.q);
        return respond(200, { query, results: query ? await searchHistory(query) : [] });
      }
    }

    if (req.method === "GET") {
      if (action === "get-profile") {
        return respond(200, {
          id: localId,
          // The whole key, for this person's own link and QR code.
          key: localKey,
          username: savedData.profile?.username || "",
          device: savedData.device?.label || "",
          displayName: myName(),
          bio: savedData.profile?.bio || "",
          avatar: savedData.profile?.avatar || null,
          createdAt: savedData.profile?.createdAt || 0,
          notifications: savedData.profile?.notifications ?? true,
          linkPreview: savedData.profile?.linkPreview ?? true,
          sounds: savedData.profile?.sounds ?? true,
          blockedPeers: listBlockedPeers(),
          // This person's other devices, whose messages are theirs too.
          siblings: [...siblingIds],
        });
      }

      // An invite to a room, which says who made it when this device knows.
      // Built here, where the creator key is: the page never holds it.
      if (action === "invite-link") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        if (!savedData.rooms[roomKey]) return respond(404, { error: "Room not found" });
        return respond(200, { link: inviteLinkFor(roomKey) });
      }

      if (action === "net-status") {
        return respond(200, {
          peers: peers.map((p) => ({ id: p.id, rooms: p.rooms, lan: !!p.lan, handshake: !!p.handshake })),
          pending: pendingPeers.size,
        });
      }

      if (action === "get-rooms") {
        const rooms = [];
        // Where each room that moved went, for a page still on an old key.
        const movedRooms = {};
        for (const [k, r] of Object.entries(savedData.rooms)) {
          // And each direct chat shown in another with the same person.
          if (r.movedTo || r.mergedInto) {
            movedRooms[k] = finalRoomKey(k);
            continue;
          }
          rooms.push({
            roomKey: k,
            name: shownRoomName(k, r),
            bio: r.bio || "",
            link: r.link || "",
            avatar: r.avatar || null,
            isHost: !!r.isHost,
            isDM: !!r.isDM,
            dmWith: r.dmWith || null,
            dmWithKey: r.dmWithKey || null,
            dmPerson: (r.isDM && r.dmPerson) || null,
            rotates: !!roomChainFor(k),
            pendingAcceptance: !!r.pendingAcceptance,
            rejected: !!(r.isDM && r.rejected),
            blockedByPeer: !!r.blockedByPeer,
            leftByPeer: !!(r.isDM && r.leftByPeer),
            ...(r.isDM && r.leftByPeer && { leftByName: r.leftByName || "" }),
            isPinned: !!r.isPinned,
            isMuted: !!r.isMuted,
            createdAt: r.createdAt || 0,
            createdBy: r.createdBy || "",
            createdByName: r.createdByName || "",
            isCreator: isRoomCreator(k),
            removedByCreator: isRemovedFromRoom(k),
            bans: normalizeRoomBans(r.bans),
            lastMessage: r.lastMessage || null,
            unreadCount: r.unreadCount || 0,
            unreadMentions: r.unreadMentions || 0,
            lastReadTs: r.lastReadTs || 0,
            readUpTo: readTime(r.readUpTo),
            members: r.members || {},
            moderation: r.moderation || null,
          });
        }
        prunePeers();
        const onlinePeers = [...new Set(peers.map((p) => p.id))];
        return respond(200, { rooms, movedRooms, peerProfiles: savedData.peerProfiles || {}, onlinePeers, idlePeers: idleOnlineIds(onlinePeers), pendingDMs: savedData.pendingDMs || {}, blockedPeers: listBlockedPeers() });
      }

      if (action === "get-history") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        const feed = await liveFeed(roomKey);
        if (!feed) {
          if (savedData.rooms[roomKey]) return respond(200, { messages: [] });
          return respond(404, { error: "Room not found" });
        }
        const messages = [];
        const dedupIds = new Set();
        for (const msg of await roomHistory(roomKey)) {
          if (msg.id && dedupIds.has(msg.id)) continue;
          if (msg.id) dedupIds.add(msg.id);
          messages.push(msg);
        }
        messages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
        return respond(200, { messages });
      }

      if (action === "receive") {
        if (!roomKey || !isValidRoomKey(roomKey)) return respond(400, { error: "Invalid room key" });
        const feed = await liveFeed(roomKey);
        if (!feed) return respond(404, { error: "Room not found" });

        const stream = new PassThrough();
        stream.write(`event: identity\ndata: ${JSON.stringify({ id: localId })}\n\n`);
        for (const _entry of await roomHistory(roomKey)) {
          stream.write(`data: ${JSON.stringify(_entry)}\n\n`);
        }
        const hb = setInterval(() => { try { stream.write("event: heartbeat\ndata: {}\n\n"); } catch {} }, KEEPALIVE_MS);
        if (!roomSseClients[roomKey]) roomSseClients[roomKey] = [];
        roomSseClients[roomKey].push(stream);
        stream.on("close", () => {
          clearInterval(hb);
          roomSseClients[roomKey] = (roomSseClients[roomKey] || []).filter((s) => s !== stream);
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
        });
      }

      if (action === "receive-all") {
        const stream = new PassThrough();
        stream.write(`event: identity\ndata: ${JSON.stringify({ id: localId })}\n\n`);

        prunePeers();
        const peerCount = new Set(peers.map((peer) => peer.fullId || peer.id)).size;
        stream.write(`event: peersCount\ndata: ${JSON.stringify({ count: peerCount })}\n\n`);

        const onlineIds = [...new Set(peers.map((p) => p.id))];
        stream.write(`event: online-peers\ndata: ${JSON.stringify({ peers: onlineIds, idle: idleOnlineIds(onlineIds) })}\n\n`);

        for (const k of Object.keys(savedData.rooms)) {
          if (savedData.rooms[k].movedTo || savedData.rooms[k].mergedInto) continue;
          const p = roomUpdatePayload(k);
          if (p) stream.write(`event: room-update\ndata: ${JSON.stringify(p)}\n\n`);
        }

        if (savedData.pendingDMs) {
          for (const [rk, dm] of Object.entries(savedData.pendingDMs)) {
            stream.write(`event: dm-invite\ndata: ${JSON.stringify({
              roomKey: rk, fromId: dm.fromId, fromUsername: dm.fromUsername,
              fromAvatar: dm.fromAvatar || null, fromBio: dm.fromBio || "",
            })}\n\n`);
          }
        }

        const hb = setInterval(() => { try { stream.write("event: heartbeat\ndata: {}\n\n"); } catch {} }, KEEPALIVE_MS);
        globalSseClients.push(stream);
        const page = pageIdOf(urlObj);
        if (page) pageStreams.set(page, (pageStreams.get(page) || 0) + 1);
        const probe = page ? setInterval(() => { try { stream.write(":\n\n"); } catch {} }, PAGE_PROBE_MS) : null;
        stream.on("close", () => {
          clearInterval(hb);
          clearInterval(probe);
          const idx = globalSseClients.indexOf(stream);
          if (idx !== -1) globalSseClients.splice(idx, 1);
          if (page) pageStreamEnded(page);
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
        });
      }
    }

    return respond(400, { error: "Unknown action" });
  } catch (err) {
    console.error("[chat] Request error:", err);
    return respond(500, { error: "Internal error" });
  }
}
