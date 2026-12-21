import { PRE_JOINED_ROOM_KEY } from "./rooms.js";
import {
  buildDirectInviteUrl,
  buildInviteUrl,
  inviteNamesCreator,
  isDirectRoomFor,
  parseDirectInvite,
  parseInvite,
  splitDirectPeer,
} from "./lib/invite.js";
import { createQrMatrix } from "./lib/qrcode-matrix.js";
import { buildDirectory, collapseMembers, holdMemberOrder, memberKey } from "./lib/members.js";
import { nameNotice } from "./lib/notice-names.js";

import { chat } from "./chat-api.js";
import {
  attachmentDriveName,
  encryptAttachment,
  opaqueAttachmentPath,
  openAttachmentStream,
  sealAttachmentStream,
  sealedAttachmentLength,
  sealsInFrames,
  UnreadableAttachment,
} from "./lib/attachment-crypto.js";
import { checkAttachmentResponse, createQueue, createWaits, whenArrived } from "./lib/attachment-load.js";
import { holdInView, shouldScrollToUnread, stickToBottom } from "./lib/scroll.js";
import { createPresenceHold, presenceWithHeld } from "./lib/presence.js";
import { collectLoadedMedia, restoreLoadedMedia } from "./lib/kept-media.js";
import { shouldRerenderMessages } from "./lib/message-sync.js";
import { joinsGroup } from "./lib/message-groups.js";
import { createSoundGate } from "./lib/sound-gate.js";
import { buildEmojiPicker, loadEmojiKeywords, rememberEmoji } from "./lib/emoji-picker.js";
import { whoReacted } from "./lib/reaction-names.js";
import { attachmentKind } from "./lib/render-rules.js";
import { applyInlineFormatting, findLinks, readHeading, splitCodeFences } from "./lib/message-format.js";
import { DecryptedUrlCache, RoomRefs } from "./lib/attachment-cache.js";
import {
  describeTooManyFiles,
  isTooManyFiles,
  MAX_UPLOAD_BATCH,
  MEDIA_GRAPHIC,
  isRefusedMedia,
  mediaChecksFor,
  screenUploadBatch,
} from "./lib/media-moderation.js";
import { scanMediaFile, scanMediaUrl } from "./lib/media-scanner.js";
import { describeUploadFailure } from "./lib/upload-failure.js";
import { assessLink, describeLinkRisk, extractFirstLink, LINK_SUSPICIOUS } from "./lib/link-safety.js";
import { menuPosition } from "./lib/menu-position.js";
import { findMentions, mentionQueryStart, mentionsPerson, orderMentionCandidates, personName } from "./lib/mentions.js";
import { chatWithPerson } from "./lib/person-chat.js";
import { forwardGapMs, forwardItems, isForwardable } from "./lib/forwarding.js";
import { draftPreview, fileKind, lastMessageOf, newestLastMessage, previewLine } from "./lib/message-preview.js";
import { isLongMessage } from "./lib/read-more.js";
import { createTimeRefresher, formatTime, nextTimeChangeMs } from "./lib/time-labels.js";
import { readReplyDrafts, setReplyDraft } from "./lib/reply-drafts.js";
import { mayFocusComposer } from "./lib/composer-focus.js";
import { messageLabel, rowStays, stepTo } from "./lib/message-keys.js";
import { copyableLink } from "./lib/link-copy.js";
import { createPicturePick, formState } from "./lib/unsaved-changes.js";
import { mimeFromName, openAction } from "./lib/file-open.js";
import { clampWidth, maxWidth, MIN_WIDTH, readWidth, saveWidth, widthForKey } from "./lib/chat-list-width.js";
import {
  findMatch,
  queryMatcher,
  roomMatchesQuery,
  searchableText,
  searchQuery,
  searchTimeLabel,
} from "./lib/message-search.js";

const S = {
  profile: null,
  rooms: {},
  peerProfiles: {},
  onlinePeers: new Set(),
  // Online but away: their PeerSky in the background or the computer idle, or
  // a phone with PeerChat in the background.
  idlePeers: new Set(),
  activeRoom: null,
  messages: {},
  reactions: {},
  reactionNotified: {},
  settings: { sounds: true, notifications: true },
  pendingDMs: {},
  blockedPeers: [],
};

const REPORT_EMAIL = "contact@p2plabs.xyz";

const REACT_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🔥"];
const AUTO_INLINE_PREVIEW_MAX_BYTES = 100 * 1024 * 1024;
// How much of an opened file this page holds before handing it to the
// browser's blob storage, which can move a big file out to disk.
const DECRYPTED_BATCH_BYTES = 16 * 1024 * 1024;

let globalES = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let lastSseTime = 0;
let sseHealthTimer = null;
let ctxTarget = null;
// Set while the room info modal is open, so a removal that arrives from the
// creator can redraw its member list. Null the rest of the time.
let refreshRoomInfoMembers = null;
let audioCtx;
// What each room's draft replies to, kept by room as the draft is, until it is
// sent or cancelled. Switching rooms used to drop it and keep only the words.
const replyTargets = new Map();
const REPLY_STORAGE_KEY = "peerchat-reply-drafts";
let mentionIdx = -1;
const roomDriveUrls = new Map();
const decryptedUrls = new DecryptedUrlCache();
const roomRefs = new RoomRefs();
// Attachments whose data has not arrived yet wait here, and are asked for
// again at once when someone comes online.
const attachmentWaits = createWaits();
const attachmentRetries = createQueue();
let draftDriveUrl = null;
const DRAFT_STORAGE_KEY = "peerchat-msg-drafts";
const ACTIVE_ROOM_KEY = "peerchat-active-room";
function saveDraft(roomKey, text) {
  try {
    const drafts = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || "{}");
    if (text.trim()) drafts[roomKey] = text; else delete drafts[roomKey];
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
  } catch {}
}
function loadDrafts() {
  try {
    const drafts = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || "{}");
    return drafts && typeof drafts === "object" ? drafts : {};
  } catch { return {}; }
}
function loadDraft(roomKey) {
  const draft = loadDrafts()[roomKey];
  return typeof draft === "string" ? draft : "";
}
// Only the id of the message replied to is stored. See lib/reply-drafts.js.
function storeReplyId(roomKey, id) {
  try {
    const drafts = setReplyDraft(readReplyDrafts(localStorage.getItem(REPLY_STORAGE_KEY)), roomKey, id);
    if (Object.keys(drafts).length) localStorage.setItem(REPLY_STORAGE_KEY, JSON.stringify(drafts));
    else localStorage.removeItem(REPLY_STORAGE_KEY);
  } catch {}
}
function storedReplyId(roomKey) {
  try { return readReplyDrafts(localStorage.getItem(REPLY_STORAGE_KEY))[roomKey] || ""; } catch { return ""; }
}
let pendingAvatar = null;
let pendingRoomAvatar = null;
let creatingRoom = false;
let messageSearchQuery = "";
// Long messages opened with Read more, so they stay open when the chat is drawn again.
const openedLongMessages = new Set();
let msgBodyIds = 0;

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(s) { return s.replace(/[&<>"']/g, (c) => ESC[c]); }

const USERNAME_ALLOWED_RE = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;

function normalizeUsernameInput(s) {
  return String(s ?? "").trim().replace(/\s+/g, " ");
}

function validateUsernameOrAlert(username) {
  const u = normalizeUsernameInput(username);
  if (!u) {
    alert("Username required.");
    return null;
  }
  if (u.length > 50) {
    alert("Username must be at most 50 characters.");
    return null;
  }
  if (!USERNAME_ALLOWED_RE.test(u)) {
    alert("Username may only contain letters, numbers, and spaces.");
    return null;
  }
  return u;
}

// Names never have anything esc() changes, so they read the same escaped.
function mentionizeEscapedPlain(escapedPlain) {
  if (!escapedPlain.includes("@")) return applyMarkdownFormatting(escapedPlain);
  const mentions = findMentions(escapedPlain, roomMentionNames(S.activeRoom));
  let withMentions = "";
  let last = 0;
  for (const { start, end, name } of mentions) {
    withMentions += escapedPlain.slice(last, start) +
      `<span class="mention" data-mention="${esc(name)}">${escapedPlain.slice(start, end)}</span>`;
    last = end;
  }
  return applyMarkdownFormatting(withMentions + escapedPlain.slice(last));
}

// The names a mention in a room can be: everyone it knows, and you.
function roomMentionNames(roomKey) {
  const names = [S.profile?.username, S.profile?.displayName];
  for (const [id, member] of Object.entries(S.rooms[roomKey]?.members || {})) {
    names.push(member?.username, S.peerProfiles[id]?.username);
  }
  return names;
}

// The person a mention names, by a name the room knows: you, someone with that
// exact name, or the same person on another of their devices ("@ada" when only
// "ada@mobile" is here).
function mentionedPeerId(name, roomKey) {
  const wanted = String(name || "").toLowerCase();
  if (!wanted) return "";
  const own = [S.profile?.username, S.profile?.displayName].filter(Boolean).map((n) => n.toLowerCase());
  if (own.includes(wanted)) return S.profile?.id || "";
  const names = (id, member) => [S.peerProfiles[id]?.username, member?.username]
    .filter(Boolean).map((n) => n.toLowerCase());
  const members = Object.entries(S.rooms[roomKey]?.members || {});
  const exact = members.find(([id, member]) => names(id, member).includes(wanted));
  if (exact) return exact[0];
  const same = members.find(([id, member]) => names(id, member).some((n) => personName(n) === personName(wanted)));
  return same ? same[0] : "";
}

// A mention opens the profile of whoever it names, as a sender's name does.
// While picking messages to forward, the message takes the click first.
$("messages")?.addEventListener("click", (e) => {
  const mention = e.target.closest?.(".mention");
  if (!mention) return;
  const name = mention.dataset.mention || mention.textContent.replace(/^@/, "");
  const id = mentionedPeerId(name, S.activeRoom);
  if (id) showUserInfo(id, name);
});

function applyMarkdownFormatting(escapedText) {
  return applyInlineFormatting(escapedText);
}

// This device, or another of this person's own: what they send is theirs.
function isOwnId(id) {
  if (!id) return false;
  if (peerIdEq(id, S.profile?.id)) return true;
  return (S.profile?.siblings || []).some((sibling) => peerIdEq(sibling, String(id).slice(0, 8)));
}

function peerIdEq(a, b) {
  return String(a || "").toLowerCase() === String(b || "").toLowerCase();
}

function formatDate(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" });
}

function dateLabelFor(ts, nowMs = Date.now()) {
  const d = new Date(ts);
  const now = new Date(nowMs);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diff = (today - msgDay) / 86400000;
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function replyDisplayText(msg) {
  const text = (msg.message || msg.text || "").trim();
  if (msg.fileName) return "📎 " + msg.fileName;
  if (/^hyper:\/\//i.test(text) && !/\s/.test(text)) {
    const name = displayNameFromHyperPath(text);
    if (name && name !== text) return "📎 " + name;
  }
  return text;
}

function displayNameFromHyperPath(url) {
  try {
    const u = url.replace(/\/+$/, "");
    const seg = u.split("/").pop() || "";
    const m = seg.match(/^\d+-(.+)$/);
    if (!m) return seg || url;
    const raw = m[1].replace(/_/g, " ");
    try { return decodeURIComponent(raw); } catch { return raw; }
  } catch {
    return url;
  }
}

function formatFileSize(bytes) {
  if (bytes == null || bytes < 0 || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function shouldAutoInline(fileSize) {
  return fileSize != null && fileSize <= AUTO_INLINE_PREVIEW_MAX_BYTES;
}

function expandLargeMedia(wrap) {
  const url = wrap.getAttribute("data-file-url");
  if (!url || wrap.dataset.loading) return;
  wrap.dataset.loading = "1";
  // The type a video plays as comes from its name.
  const fileName = wrap.querySelector(".msg-file-attach-name")?.textContent;
  const mediaType = wrap.getAttribute("data-large-type") || 'image';
  const isVideo = mediaType === 'video';
  const kind = isVideo ? "video" : "picture";
  const note = cardNote(wrap, `Loading the ${kind}…`);
  const el = document.createElement(isVideo ? 'video' : 'img');
  el.className = 'msg-file-img';
  el.dataset.mediaKey = url;
  // The name it downloads as from the picture viewer.
  if (fileName) el.dataset.fileName = fileName;
  if (isVideo) {
    el.controls = true;
    el.preload = 'metadata';
    el.muted = true;
  } else {
    el.alt = 'image';
    el.loading = 'lazy';
  }
  const roomKey = roomRefs.key(wrap.getAttribute("data-file-room"));
  const src = wrap.getAttribute("data-file-enc") === "1"
    ? loadWhenArrived(url, () => resolveDecryptedUrl(url, roomKey, fileName), () => wrap.isConnected)
    : Promise.resolve(url);
  src.then((s) => {
    if (!s || !wrap.isConnected) return;
    el.src = s;
    wrap.replaceWith(el);
    el.focus();
  }).catch(() => { note.textContent = `This ${kind} can't be opened`; })
    .finally(() => { delete wrap.dataset.loading; });
}

// Open, by click or by key. An encrypted file opens decrypted: its address on
// the drive only holds the sealed bytes.
function openFileAttachment(wrap) {
  const url = wrap?.getAttribute("data-file-url");
  if (!url) return;
  if (wrap.classList.contains("large-media-placeholder")) {
    expandLargeMedia(wrap);
  } else if (wrap.getAttribute("data-file-enc") === "1") {
    if (wrap.dataset.loading) return;
    wrap.dataset.loading = "1";
    const name = wrap.querySelector(".msg-file-attach-name")?.textContent || "";
    const roomKey = roomRefs.key(wrap.getAttribute("data-file-room"));
    const note = cardNote(wrap, "Loading the file…");
    loadWhenArrived(url, () => resolveDecryptedUrl(url, roomKey, name), () => wrap.isConnected)
      .then((src) => {
        note.remove();
        if (src && wrap.isConnected) openDecrypted(src, name);
      })
      .catch(() => { note.textContent = "This file can't be opened"; })
      .finally(() => { delete wrap.dataset.loading; });
  } else {
    window.open(url);
  }
}

// A text file opens in a tab, as text. Anything else is saved under its own
// name, where a blob of no known type was saved under the blob's id.
function openDecrypted(src, name) {
  if (openAction(name) === "tab") {
    window.open(src);
    return;
  }
  const a = document.createElement("a");
  a.href = src;
  a.download = sanitizeDownloadFilename(name);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function isHyperFileUrl(url) {
  if (!(/^hyper:\/\//i.test(url))) return false;
  if (isImageFile(url) || isVideoFile(url)) return false;
  const match = url.match(/^hyper:\/\/[^\/]+\/(.+)/i);
  return !!(match && match[1]);
}

function sanitizeDownloadFilename(name) {
  return (name || "download").replace(/[/\\?%*:|"<>]/g, "_").slice(0, 200) || "download";
}

async function downloadHyperFile(url, filename, roomKey = null) {
  const safe = sanitizeDownloadFilename(filename || displayNameFromHyperPath(url));
  try {
    // Asked before anything downloads: the file is written as it arrives, and
    // a big one takes longer than the click that opened the dialog stays valid.
    const handle = await pickSaveFile(safe);
    if (handle === false) return;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    if (handle) {
      const writable = await handle.createWritable();
      try {
        if (roomKey) {
          for await (const piece of openAttachmentStream(resp.body, roomKey)) await writable.write(piece);
          await writable.close();
        } else if (resp.body) {
          await resp.body.pipeTo(writable);
        } else {
          await writable.close();
        }
      } catch (err) {
        await writable.abort().catch(() => {});
        throw err;
      }
      return;
    }
    const blob = roomKey ? await decryptedBlob(resp, roomKey, mimeFromName(filename)) : await resp.blob();
    const obj = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = obj;
    a.download = safe;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(obj), 2500);
  } catch (err) {
    console.error("[chat] Download:", err);
    alert("Could not download this file. Use Open (name or icon) to open it in a new tab.");
  }
}

// Hands a file to the browser as a download, which PeerSky lists with its
// other downloads and saves where they go.
function downloadFrom(href, fileName) {
  const a = document.createElement("a");
  a.href = href;
  a.download = sanitizeDownloadFilename(fileName);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function downloadBlob(blob, fileName) {
  const href = URL.createObjectURL(blob);
  downloadFrom(href, fileName);
  // Long enough for the download to have started.
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

// A picture or video from a message, downloaded under the name it was sent
// with. A sealed one is opened here first, or was already for the chat to
// show it, so what is saved is the picture itself and never its sealed bytes.
async function saveMediaFile({ url, fileName, roomKey = null }) {
  const name = fileName || displayNameFromHyperPath(url);
  try {
    if (roomKey) {
      downloadFrom(await resolveDecryptedUrl(url, roomKey, name), name);
      return;
    }
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    downloadBlob(await resp.blob(), name);
  } catch (err) {
    console.error("[chat] Download:", err);
    alert(`Could not download ${name}.`);
  }
}

// A message's file from its menu: a picture or video as above, any other file
// the way its own download button saves it.
function downloadAttachment(msg) {
  const kind = attachmentKind(msg?.message, msg);
  if (!kind) return;
  const url = msg.message.trim();
  const roomKey = kind === "encrypted" ? (msg.fileKey || msg.roomKey || S.activeRoom) : null;
  if (fileKind(msg.fileName) === "file") return downloadHyperFile(url, msg.fileName, roomKey);
  return saveMediaFile({ url, fileName: msg.fileName, roomKey });
}

// The save dialog where there is one: a file to write to, false when it was
// cancelled, or null to fall back to a download link.
async function pickSaveFile(suggestedName) {
  if (typeof window.showSaveFilePicker !== "function") return null;
  try {
    return await window.showSaveFilePicker({ suggestedName });
  } catch (err) {
    if (err?.name === "AbortError") return false;
    console.warn("[chat] Save dialog unavailable, using download link:", err);
    return null;
  }
}

// Opened as it arrives and handed to the browser a batch at a time, so a big
// file is never all in this page's memory.
async function decryptedBlob(resp, roomKey, type) {
  let blob = new Blob([], { type });
  let batch = [];
  let batchBytes = 0;
  for await (const piece of openAttachmentStream(resp.body, roomKey)) {
    batch.push(piece);
    batchBytes += piece.byteLength;
    if (batchBytes >= DECRYPTED_BATCH_BYTES) {
      blob = new Blob([blob, ...batch], { type });
      batch = [];
      batchBytes = 0;
    }
  }
  return new Blob([blob, ...batch], { type });
}

function fileAttachHtml(url, fileNameOpt, fileSizeOpt, extraAttrs = "") {
  const name = fileNameOpt || displayNameFromHyperPath(url);
  const sizeLbl = formatFileSize(fileSizeOpt);
  const escU = esc(url);
  const escN = esc(name);
  return `<div class="msg-file-attach" data-file-url="${escU}"${extraAttrs}>
    <div class="msg-file-attach-open" role="link" tabindex="0" aria-label="Open ${escN} in new tab">
      <div class="msg-file-attach-icon"><img class="msg-file-attach-icon-img" src="./assets/svg/p2p.svg" alt="" width="36" height="36" /></div>
      <div class="msg-file-attach-info">
        <span class="msg-file-attach-name">${escN}</span>
        ${sizeLbl ? `<span class="msg-file-attach-size">${esc(sizeLbl)}</span>` : ""}
      </div>
    </div>
    <button type="button" class="msg-file-attach-dl-btn" aria-label="Download ${escN}" data-file-url="${escU}" data-file-name="${escN}"${extraAttrs}>
      <img class="msg-file-attach-dl-icon" src="./assets/svg/download.svg" alt="" width="20" height="20" />
    </button>
  </div>`;
}

function largeMediaHtml(url, fileNameOpt, fileSizeOpt, mediaType, extraAttrs = "") {
  const name = fileNameOpt || displayNameFromHyperPath(url);
  const sizeLbl = formatFileSize(fileSizeOpt);
  const escU = esc(url);
  const escN = esc(name);
  const iconSvg = './assets/svg/p2p.svg';
  return `<div class="msg-file-attach large-media-placeholder" data-file-url="${escU}" data-large-type="${mediaType}"${extraAttrs}>
    <div class="msg-file-attach-open" role="button" tabindex="0" aria-label="Load ${escN}">
      <div class="msg-file-attach-icon"><img class="msg-file-attach-icon-img" src="${iconSvg}" alt="" width="36" height="36" /></div>
      <div class="msg-file-attach-info">
        <span class="msg-file-attach-name">${escN}</span>
        ${sizeLbl ? `<span class="msg-file-attach-size">${esc(sizeLbl)}</span>` : ""}
      </div>
    </div>
    <button type="button" class="msg-file-attach-dl-btn" aria-label="Download ${escN}" data-file-url="${escU}" data-file-name="${escN}"${extraAttrs}>
      <img class="msg-file-attach-dl-icon" src="./assets/svg/download.svg" alt="" width="20" height="20" />
    </button>
  </div>`;
}

function insertAtCaret(textarea, text) {
  if (!textarea) return;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const v = textarea.value;
  textarea.value = v.slice(0, start) + text + v.slice(end);
  const pos = start + text.length;
  textarea.setSelectionRange(pos, pos);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

// Closing the emoji panel puts you back in the message box, unless you went
// on to type somewhere else, such as the room search.
function closeEmojiPanel() {
  const panel = $("emoji-panel");
  if (!panel?.classList.contains("open")) return;
  const active = document.activeElement;
  panel.classList.remove("open");
  panel.setAttribute("aria-hidden", "true");
  focusMessageInput(panel.contains(active) ? null : active);
}

// The message box, unless a window is open or another field is being typed in.
function focusMessageInput(active = document.activeElement) {
  const input = $("message-input");
  if (mayFocusComposer({ active, input, modalOpen: !!document.querySelector(".modal.open") })) input.focus();
}

let composerPicker = null;
function composerEmojiPicker() {
  if (!composerPicker) {
    composerPicker = loadEmojiKeywords().then((keywords) => buildEmojiPicker($("emoji-panel"), {
      keywords,
      pick: (emoji) => {
        rememberEmoji(emoji);
        insertAtCaret($("message-input"), emoji);
        closeEmojiPanel();
      },
      close: closeEmojiPanel,
    }));
    composerPicker.catch(() => { composerPicker = null; });
  }
  return composerPicker;
}

async function toggleEmojiPanel() {
  const panel = $("emoji-panel");
  if (!panel) return;
  if (panel.classList.contains("open")) {
    closeEmojiPanel();
    return;
  }
  panel.classList.add("open");
  panel.setAttribute("aria-hidden", "false");
  if (!panel.querySelector(".emoji-search")) {
    const p = document.createElement("p");
    p.className = "emoji-load-msg muted small";
    p.textContent = "Loading…";
    panel.replaceChildren(p);
  }
  try {
    const picker = await composerEmojiPicker();
    picker.refresh();
    picker.focus();
  } catch (err) {
    console.error("[chat] emojilib:", err);
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "Could not load emoji keywords.";
    panel.replaceChildren(p);
  }
}

// Fetch, decrypt, and hand back a blob URL. Cached per attachment URL.
function resolveDecryptedUrl(url, roomKey, fileName) {
  const type = mimeFromName(fileName);
  return decryptedUrls.get(url, roomKey, async () => {
    if (!roomKey) throw new UnreadableAttachment("No key for this attachment");
    const resp = checkAttachmentResponse(await fetch(url));
    return URL.createObjectURL(await decryptedBlob(resp, roomKey, type));
  }, type);
}

// An attachment asked for until its data arrives, while `shown()` says it is on
// screen. The tries after the first take turns on each drive.
function loadWhenArrived(url, load, shown) {
  let drive = url;
  try { drive = new URL(url).host; } catch {}
  return whenArrived(load, {
    shown,
    wait: attachmentWaits.wait,
    retry: (run) => attachmentRetries(drive, run),
  });
}

// What shows in an attachment's place while it loads, or once it turns out it
// cannot be opened.
function attachmentNote(text) {
  const note = document.createElement("span");
  note.className = "msg-attach-note muted small";
  note.textContent = text;
  return note;
}

// The same, under a file card's name.
function cardNote(wrap, text) {
  const info = wrap.querySelector(".msg-file-attach-info");
  const note = info?.querySelector(".msg-attach-note") || attachmentNote(text);
  note.textContent = text;
  info?.appendChild(note);
  return note;
}

function encAttrs(roomKey) {
  return ` data-file-enc="1" data-file-room="${roomRefs.ref(roomKey)}"`;
}

function encryptedAttachmentHtml(url, msg) {
  // What opens the file: its own key in a room whose keys rotate, otherwise
  // the room's.
  const roomKey = msg.fileKey || msg.roomKey || S.activeRoom;
  const name = msg.fileName || "";
  const attrs = encAttrs(roomKey);
  const kind = isImageFile(name) ? "image" : isVideoFile(name) ? "video" : "file";
  if (kind === "file") return fileAttachHtml(url, name, msg.fileSize, attrs);
  if (!shouldAutoInline(msg.fileSize)) return largeMediaHtml(url, name, msg.fileSize, kind, attrs);
  const tag = kind === "video" ? "video" : "img";
  const extra = kind === "video" ? " controls preload=\"metadata\" muted" : " alt=\"image\" loading=\"lazy\"";
  return `<${tag} class="msg-file-img" data-enc-src="${esc(url)}" data-file-room="${roomRefs.ref(roomKey)}" data-file-name="${esc(name)}"${extra}></${tag}>`;
}

// Screens what arrived, not only what is sent. The sending side can be stripped
// out by anyone running a modified build, which is why the text filters check
// inbound messages too.
// Pictures the reader has chosen to see despite the screen hiding them. Outside
// the render on purpose: the pane is rebuilt whenever a message arrives, and the
// decision has to outlive that or the picture comes back hidden every time.
const revealedMedia = new Set();

async function screenIncomingMedia(el, src) {
  // Already asked for and answered. Screening it again only hides a picture the
  // reader is looking at.
  if (revealedMedia.has(src)) {
    el.src = src;
    return;
  }
  const kind = el.tagName === "VIDEO" ? "video" : "image";
  const verdict = await scanMediaUrl(src, kind);
  if (isRefusedMedia(verdict)) {
    hideMediaBehindNotice(el, src, verdict);
    return;
  }
  el.src = src;
}

// Hiding it is a warning, not a verdict. The classifier is wrong often enough
// that whoever was sent the picture has to be able to look at it.
function hideMediaBehindNotice(el, src, verdict) {
  const notice = document.createElement("div");
  notice.className = "msg-media-blocked";

  const label = document.createElement("span");
  label.textContent = verdict === MEDIA_GRAPHIC ? "Hidden: this looks violent or graphic" : "Hidden: this looks explicit";
  notice.appendChild(label);

  const reveal = document.createElement("button");
  reveal.type = "button";
  reveal.className = "msg-media-reveal";
  reveal.textContent = "Show anyway";
  reveal.addEventListener("click", () => {
    revealedMedia.add(src);
    el.src = src;
    notice.replaceWith(el);
  });
  notice.appendChild(reveal);

  el.replaceWith(notice);
}

// Your own upload was already screened before it was sent, so re-checking it
// on your own screen only means seeing your own picture hidden from you.
function isOwnMessageMedia(el) {
  return !!el.closest(".msg-right");
}

function hydrateEncryptedMedia(root) {
  for (const el of root.querySelectorAll("[data-enc-src]")) {
    const url = el.getAttribute("data-enc-src");
    el.removeAttribute("data-enc-src");
    el.dataset.mediaKey = url;
    const own = isOwnMessageMedia(el);
    const kind = el.tagName === "VIDEO" ? "video" : "picture";
    const note = attachmentNote(`Loading the ${kind}…`);
    el.replaceWith(note);
    const roomKey = roomRefs.key(el.getAttribute("data-file-room"));
    loadWhenArrived(url, () => resolveDecryptedUrl(url, roomKey, el.getAttribute("data-file-name")), () => note.isConnected)
      .then((src) => {
        if (!src || !note.isConnected) return;
        note.replaceWith(el);
        return own ? (el.src = src) : screenIncomingMedia(el, src);
      })
      .catch(() => { if (note.isConnected) note.textContent = `This ${kind} can't be opened`; });
  }

  // Unencrypted attachments come straight off a drive, so they are screened
  // where they are rendered rather than after a decrypt.
  for (const el of root.querySelectorAll("img.msg-file-img[src], video.msg-file-img[src]")) {
    if (el.dataset.screened) continue;
    el.dataset.screened = "1";
    if (!el.dataset.mediaKey) el.dataset.mediaKey = el.getAttribute("src") || "";
    if (isOwnMessageMedia(el)) continue;
    const src = el.getAttribute("src");
    if (src) void screenIncomingMedia(el, src);
  }
}

function legacyAttachmentHtml(url, msg) {
  const name = esc(msg.fileName || "");
  if (isImageFile(url)) {
    return shouldAutoInline(msg.fileSize)
      ? `<img class="msg-file-img" src="${esc(url)}" data-file-name="${name}" alt="image" loading="lazy" />`
      : largeMediaHtml(url, msg.fileName, msg.fileSize, "image");
  }
  if (isVideoFile(url)) {
    return shouldAutoInline(msg.fileSize)
      ? `<video class="msg-file-img" src="${esc(url)}" data-file-name="${name}" controls preload="metadata" muted></video>`
      : largeMediaHtml(url, msg.fileName, msg.fileSize, "video");
  }
  return fileAttachHtml(url, msg.fileName, msg.fileSize);
}

function linkify(text, msg) {
  if (!text) return "";
  const trimmed = text.trim();
  const kind = attachmentKind(text, msg);
  if (kind === "encrypted") return encryptedAttachmentHtml(trimmed, msg);
  if (kind === "upload") return legacyAttachmentHtml(trimmed, msg);
  return splitCodeFences(text)
    .map((part) => (part.code ? codeBlockHtml(part.text) : proseHtml(part.text)))
    .join("");
}

// A heading is a block of its own, so the line breaks either side of it are
// already there and a <br> would add a blank line.
function proseHtml(text) {
  const lines = text.split("\n").map((line) => {
    const heading = readHeading(line);
    return heading.level
      ? { heading: true, html: `<span class="msg-h msg-h${heading.level}">${linkifyLine(heading.text)}</span>` }
      : { heading: false, html: linkifyLine(line) };
  });
  return lines.map((line, index) => (
    (index > 0 && !line.heading && !lines[index - 1].heading ? "<br>" : "") + line.html
  )).join("");
}

// The links in a line (lib/message-format.js findLinks): never inside inline
// `code`, which goes on as text and is made code with the other marks.
function linkifyLine(text) {
  const parts = [];
  let last = 0;
  for (const { start, end, url } of findLinks(text)) {
    if (start > last) parts.push(mentionizeEscapedPlain(esc(text.slice(last, start))));
    if (url.includes('@') && !url.includes('://')) {
      parts.push(`<a href="mailto:${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`);
    } else {
      parts.push(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`);
    }
    last = end;
  }
  if (last < text.length) parts.push(mentionizeEscapedPlain(esc(text.slice(last))));
  return parts.join("");
}

function codeBlockHtml(code) {
  return `<div class="msg-code-block"><div class="msg-code-head"><span>Code</span>` +
    `<button type="button" class="msg-code-copy">Copy</button></div><pre><code>${esc(code)}</code></pre></div>`;
}

// Code copies with a click: a block from its button, inline code from itself.
function wireCodeCopy(container) {
  container.querySelectorAll(".msg-code-copy").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const code = button.closest(".msg-code-block")?.querySelector("code")?.textContent || "";
      copyText(code).then(() => {
        button.textContent = "Copied!";
        setTimeout(() => { button.textContent = "Copy"; }, 1500);
      });
    });
  });
  container.querySelectorAll("code.msg-inline-code").forEach((code) => {
    code.addEventListener("click", (event) => {
      event.stopPropagation();
      copyText(code.textContent || "").then(() => {
        code.classList.add("copied");
        setTimeout(() => code.classList.remove("copied"), 1200);
      });
    });
  });
}

const MAX_DATA_IMAGE_URL_LEN = 1_500_000;
function safeAvatarUrl(u) {
  if (u == null || typeof u !== "string") return "";
  const t = u.trim();
  if (!t.startsWith("data:image/") || t.length > MAX_DATA_IMAGE_URL_LEN) return "";
  return t;
}

function chatMessageRenders(m) {
  if (!m) return false;
  if (m.type === "reaction") return false;
  if (m.type === "system") {
    const text = systemText(m);
    return typeof text === "string" && text.trim().length > 0;
  }
  const text = typeof m.message === "string" ? m.message : "";
  if (text.trim().length > 0) return true;
  if (m.fileName) return true;
  const t = text.trim();
  return !!(t && /^hyper:\/\//i.test(t) && isHyperFileUrl(t));
}

function processReactionEntry(roomKey, msg) {
  if (!msg.msgId || !msg.sender) return;
  if (!S.reactions[roomKey]) S.reactions[roomKey] = {};
  if (!S.reactions[roomKey][msg.msgId]) S.reactions[roomKey][msg.msgId] = {};
  const byUser = S.reactions[roomKey][msg.msgId];
  if (byUser[msg.sender] && byUser[msg.sender].ts > (msg.timestamp || 0)) return;
  if (!msg.emoji) { delete byUser[msg.sender]; } else {
    byUser[msg.sender] = { emoji: msg.emoji, username: msg.senderName || msg.sender, ts: msg.timestamp || 0 };
  }
}

function extractReactions(roomKey, rawMsgs) {
  S.reactions[roomKey] = {};
  const chat = [];
  for (const m of rawMsgs) {
    if (m.type === "reaction") processReactionEntry(roomKey, m);
    else if (chatMessageRenders(m)) chat.push(m);
  }
  return chat;
}

function getReactionSummary(roomKey, msgId) {
  const byUser = S.reactions[roomKey]?.[msgId];
  if (!byUser) return [];
  const grouped = {};
  for (const [peerId, { emoji, username }] of Object.entries(byUser)) {
    if (!emoji) continue;
    if (!grouped[emoji]) grouped[emoji] = [];
    grouped[emoji].push({ peerId, username });
  }
  return Object.entries(grouped).map(([emoji, users]) => ({ emoji, users, count: users.length }));
}

function renderReactionBubbles(roomKey, msgId) {
  const summary = getReactionSummary(roomKey, msgId);
  const frag = document.createDocumentFragment();
  for (const { emoji, users, count } of summary) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "reaction-bubble";
    const isMine = users.some(u => u.peerId === S.profile?.id);
    if (isMine) b.classList.add("reaction-mine");
    const names = whoReacted(users, {
      isOwn: isOwnId,
      nameOf: (u) => S.peerProfiles[u.peerId]?.username || u.username,
    });
    const who = document.createElement("span");
    who.className = "reaction-who";
    who.setAttribute("aria-hidden", "true");
    who.textContent = names;
    b.append(`${emoji} ${count}`, who);
    b.setAttribute("aria-description", names);
    b.addEventListener("mouseenter", () => showWhoReacted(b, who));
    b.addEventListener("focus", () => showWhoReacted(b, who));
    b.addEventListener("mouseleave", () => b.classList.remove("show-who"));
    b.addEventListener("blur", () => b.classList.remove("show-who"));
    b.addEventListener("click", (e) => { e.stopPropagation(); sendReaction(roomKey, msgId, emoji); });
    frag.appendChild(b);
  }
  return frag;
}

// Above the bubble where the chat has room for it, below it at the top, and
// leaning left where it would run past the right edge.
function showWhoReacted(bubble, who) {
  bubble.classList.add("show-who");
  const box = ($("messages") || document.documentElement).getBoundingClientRect();
  const at = bubble.getBoundingClientRect();
  bubble.classList.toggle("who-below", at.top - who.offsetHeight - 6 < box.top);
  bubble.classList.toggle("who-end", at.left + who.offsetWidth > box.right - 4);
}

function updateReactionBubblesFor(msgId) {
  const rk = S.activeRoom;
  if (!rk) return;
  const el = document.querySelector(`[data-msg-id="${CSS.escape(String(msgId))}"]`);
  if (!el) return;
  let row = el.querySelector(".msg-reactions");
  if (!row) {
    row = document.createElement("div");
    row.className = "msg-reactions";
    const timeEl = el.querySelector(".msg-time");
    if (timeEl) el.insertBefore(row, timeEl);
    else el.appendChild(row);
  }
  row.replaceChildren(renderReactionBubbles(rk, msgId));
  row.style.display = row.childNodes.length ? "" : "none";
}

async function sendReaction(roomKey, msgId, emoji) {
  const existing = S.reactions[roomKey]?.[msgId]?.[S.profile?.id];
  const finalEmoji = (existing?.emoji === emoji) ? "" : emoji;
  try {
    await chat.react(roomKey, { msgId, emoji: finalEmoji });
    if (finalEmoji) playSound("pop");
  } catch (err) { console.error("[chat] react:", err); }
}

let _activeReactPicker = null;
let _reactPickerDismiss = null;
function closeReactPicker() {
  if (_reactPickerDismiss) document.removeEventListener("click", _reactPickerDismiss, true);
  _reactPickerDismiss = null;
  if (_activeReactPicker) { _activeReactPicker.remove(); _activeReactPicker = null; }
}

// Opens a reaction popup above `at`, the box of what opened it, or below where
// it does not fit, and closes it on a click anywhere else.
function openReactPopup(popup, at) {
  closeReactPicker();
  document.body.appendChild(popup);
  _activeReactPicker = popup;
  const above = at.top - popup.offsetHeight - 4;
  const below = Math.min(at.bottom + 4, window.innerHeight - popup.offsetHeight - 4);
  popup.style.top = Math.max(4, above >= 4 ? above : below) + "px";
  popup.style.left = Math.max(4, Math.min(at.left, window.innerWidth - popup.offsetWidth - 4)) + "px";
  const dismiss = (ev) => {
    if (!popup.contains(ev.target)) closeReactPicker();
  };
  _reactPickerDismiss = dismiss;
  setTimeout(() => { if (_reactPickerDismiss === dismiss) document.addEventListener("click", dismiss, true); }, 0);
}

function showReactPicker(anchor, roomKey, msgId) {
  const picker = document.createElement("div");
  picker.className = "react-picker";
  picker.setAttribute("role", "toolbar");
  picker.setAttribute("aria-label", "React");
  for (const em of REACT_EMOJIS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "react-picker-btn";
    b.textContent = em;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      closeReactPicker();
      sendReaction(roomKey, msgId, em);
      // Picked by keyboard: the focus goes back to the message.
      if (e.detail === 0) focusBackToMsg();
    });
    picker.appendChild(b);
  }
  const more = document.createElement("button");
  more.type = "button";
  more.className = "react-picker-btn react-picker-more";
  more.title = "More reactions";
  more.setAttribute("aria-label", "More reactions");
  more.innerHTML = '<span class="icon icon-plus" aria-hidden="true"></span>';
  more.addEventListener("click", (e) => {
    e.stopPropagation();
    // Placed by the bar, as the button that opened the bar goes when it closes.
    void showReactEmojiPicker(picker.getBoundingClientRect(), roomKey, msgId);
  });
  picker.appendChild(more);
  openReactPopup(picker, anchor.getBoundingClientRect());
  picker.addEventListener("keydown", (e) => popupKeys(e, picker, closeReactPicker));
  picker.querySelector("button")?.focus();
}

// Any emoji as a reaction, from the + after the quick ones.
async function showReactEmojiPicker(at, roomKey, msgId) {
  let keywords;
  try {
    keywords = await loadEmojiKeywords();
  } catch (err) {
    console.error("[chat] emojilib:", err);
    return;
  }
  const popup = document.createElement("div");
  popup.className = "react-emoji-picker";
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "React with an emoji");
  const picker = buildEmojiPicker(popup, {
    keywords,
    pick: (emoji, byKeyboard) => {
      rememberEmoji(emoji);
      closeReactPicker();
      sendReaction(roomKey, msgId, emoji);
      if (byKeyboard) focusBackToMsg();
    },
    close: () => {
      closeReactPicker();
      focusBackToMsg();
    },
  });
  openReactPopup(popup, at);
  picker.refresh();
  picker.focus();
}

const _blobUrlCache = new Map();
const _blobToDataCache = new Map();
function dataToBlobUrl(dataUrl) {
  if (_blobUrlCache.has(dataUrl)) return _blobUrlCache.get(dataUrl);
  try {
    const [hdr, b64] = dataUrl.split(",");
    const mime = hdr.match(/:(.*?);/)?.[1] || "image/jpeg";
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([arr], { type: mime }));
    _blobUrlCache.set(dataUrl, url);
    _blobToDataCache.set(url, dataUrl);
    return url;
  } catch { return dataUrl; }
}

function avatar(name, sz, customUrl) {
  const safe = safeAvatarUrl(customUrl);
  if (safe) return dataToBlobUrl(safe);
  return typeof LetterAvatar !== "undefined"
    ? LetterAvatar.generate(name || "?", sz || 40)
    : "";
}

// A picture is made small here (369px, about 27 KB), so a photo straight off a
// phone is fine: refusing anything over 1 MB turned most of them away. The cap
// only keeps a huge file from being decoded at all.
const MAX_PICTURE_FILE_BYTES = 30 * 1024 * 1024;

function resizeImage(file, maxPx = 369) {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_PICTURE_FILE_BYTES) { reject(new Error("Pick a picture under 30 MB")); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        const s = Math.min(maxPx / Math.max(img.width, img.height), 1);
        c.width = img.width * s; c.height = img.height * s;
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL("image/jpeg", 0.8));
      };
      img.onerror = () => reject(new Error("This picture could not be opened. Try a JPEG or PNG."));
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// One attachment drive per room, named from the room key so nothing in the
// P2P data lists identifies the room.
async function getRoomDriveUrl(roomKey) {
  if (roomDriveUrls.has(roomKey)) return roomDriveUrls.get(roomKey);
  try {
    const name = await attachmentDriveName(roomKey);
    const resp = await fetch("hyper://localhost/?key=" + name, { method: "POST" });
    if (resp.ok) {
      const text = await resp.text();
      const match = text.match(/(hyper:\/\/[a-f0-9]+\/)/);
      let url = match ? match[1] : text.trim();
      if (!url.endsWith("/")) url += "/";
      roomDriveUrls.set(roomKey, url);
      return url;
    }
  } catch (e) { console.error("Drive init error:", e); }
  return null;
}

async function getDraftDriveUrl() {
  if (draftDriveUrl) return draftDriveUrl;
  try {
    const resp = await fetch("hyper://localhost/?key=peerchat-rooms", { method: "POST" });
    if (resp.ok) {
      const text = await resp.text();
      const match = text.match(/(hyper:\/\/[a-f0-9]+\/)/);
      draftDriveUrl = match ? match[1] : text.trim();
      if (!draftDriveUrl.endsWith("/")) draftDriveUrl += "/";
      return draftDriveUrl;
    }
  } catch (e) { console.error("Draft drive init error:", e); }
  return null;
}

async function saveDrafts() {
  try {
    const base = await getDraftDriveUrl();
    if (!base) return;
    for (const [rk, room] of Object.entries(S.rooms)) {
      const payload = {
        roomKey: rk,
        name: room.name || "",
        bio: room.bio || "",
        avatar: room.avatar || null,
        createdAt: room.createdAt || null,
        createdBy: room.createdBy || "",
        createdByName: room.createdByName || "",
        savedAt: Date.now(),
      };
      await fetch(`${base}${rk}.json`, {
        method: "PUT",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" },
      }).catch(() => {});
    }
  } catch (e) { console.error("saveDrafts error:", e); }
}

// Kept in step with IMAGE_EXT and VIDEO_EXT in lib/media-scanner.js: a format
// that renders but is not recognised by the screener uploads unchecked.
function isImageFile(name) { return /\.(jpg|jpeg|png|gif|webp|svg|avif|heic|heif)$/i.test(name); }
function isVideoFile(name) { return /\.(mp4|webm|mov|ogg|m4v|mkv|avi|3gp)$/i.test(name); }

// Read already on one of this person's devices, as far as the chat says: a
// message from before that time is not news, though it comes now.
function readAlready(room, msg) {
  const upTo = Number(room?.readUpTo) || 0;
  // Not one still ahead of this computer's clock: it came from a clock running
  // ahead, and what others send meanwhile is new (lib/read-sync.js).
  return upTo > 0 && upTo <= Date.now() && Number(msg?.timestamp) <= upTo;
}

function updateTabTitle() {
  let total = 0;
  for (const r of Object.values(S.rooms)) total += (r.unreadCount || 0);
  document.title = total > 0 ? `(${total}) PeerChat` : "PeerChat";
}

function copyText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  return fallbackCopy(text);
}

function fallbackCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;opacity:0;left:-9999px";
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); } catch {}
  document.body.removeChild(ta);
  return Promise.resolve();
}

const _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
const _audioBuffers = {};

function initAudio() {
  if (_audioCtx.state === "suspended") _audioCtx.resume();
  ["send", "receive", "notification", "pop"].forEach(file => {
    if (_audioBuffers[file]) return;
    fetch(`./assets/sound/${file}.mp3`)
      .then(r => r.arrayBuffer())
      .then(buf => _audioCtx.decodeAudioData(buf))
      .then(decoded => { _audioBuffers[file] = decoded; })
      .catch(err => console.warn("Sound preload failed:", file, err));
  });
}

// What arrives in a burst sounds once (lib/sound-gate.js); a send always does.
const incomingSound = createSoundGate();

function playSound(type) {
  if (type === "send" || type === "receive" || type === "pop") {
    if (!S.settings.sounds) return;
  } else {
    if (!S.settings.notifications) return;
  }
  const room = S.rooms[S.activeRoom];
  if (room?.isMuted && type !== "mention" && type !== "send") return;
  if (type !== "send" && !incomingSound.allow()) return;
  const fileMap = { send: "send", receive: "receive", message: "notification", mention: "notification", pop: "pop" };
  const file = fileMap[type] || "receive";
  if (_audioCtx.state === "suspended") _audioCtx.resume();
  const play = (buf) => {
    try {
      const src = _audioCtx.createBufferSource();
      const gain = _audioCtx.createGain();
      gain.gain.value = 0.5;
      src.buffer = buf;
      src.connect(gain);
      gain.connect(_audioCtx.destination);
      src.start(0);
    } catch (e) { console.warn("playSound error:", e); }
  };
  if (_audioBuffers[file]) {
    play(_audioBuffers[file]);
  } else {
    fetch(`./assets/sound/${file}.mp3`)
      .then(r => r.arrayBuffer())
      .then(buf => _audioCtx.decodeAudioData(buf))
      .then(decoded => { _audioBuffers[file] = decoded; play(decoded); })
      .catch((err) => {
        console.warn("playSound decode failed, trying <audio>:", file, err);
        const a = new Audio(`./assets/sound/${file}.mp3`);
        a.volume = 0.42;
        a.play().catch(() => {});
      });
  }
}

function hideBoot() {
  $("boot-screen")?.setAttribute("hidden", "");
}

// An invite carries the room key, so it is read once and wiped from the URL
// before the app renders; history and the address bar must not keep it.
// The whole link is kept for the join as well: it can say who made the room,
// with a secret as private as the key.
let pendingInvite = null;
let pendingInviteLink = "";
let pendingDirectInvite = null;
function takeInviteFromAddress() {
  const room = parseInvite(location.hash);
  const person = parseDirectInvite(location.hash);
  if (!room && !person) return false;
  pendingInvite = room;
  pendingInviteLink = room ? location.hash : "";
  pendingDirectInvite = person;
  try { history.replaceState(null, "", location.pathname + location.search); } catch {}
  return true;
}
takeInviteFromAddress();

// A link opened in a tab that already shows PeerChat only changes the part
// after the #, so the page does not load again and the invite was never read.
addEventListener("hashchange", () => {
  // Before a profile exists the invite waits, and is opened once there is one.
  if (takeInviteFromAddress() && S.profile?.username) void consumeInvite();
});

async function consumeInvite() {
  // Each invite is opened once, however the page came to read it.
  const directInvite = pendingDirectInvite;
  const invite = pendingInvite;
  const inviteLink = pendingInviteLink;
  pendingDirectInvite = null;
  pendingInvite = null;
  pendingInviteLink = "";
  // A personal link names a person rather than a room, so it asks them: the
  // whole key, or the peer id of an older link.
  if (directInvite) {
    const { id, key } = splitDirectPeer(directInvite);
    if (id && id !== S.profile?.id) {
      const known = S.rooms[PRE_JOINED_ROOM_KEY]?.members?.[id];
      const name = S.peerProfiles[id]?.username || known?.username || id;
      try {
        await openDM(id, name, key);
      } catch (err) {
        console.error("[chat] personal invite:", err);
      }
    }
    return;
  }
  if (!invite) return;
  try {
    // A room here already is joined again only to take who made it, when
    // the link says.
    if (!S.rooms[invite] || inviteNamesCreator(inviteLink)) {
      await chat.joinRoom(invite, inviteLink);
      await loadRooms();
      renderRoomList();
    }
    await openRoom(invite);
  } catch (err) {
    console.error("[chat] invite:", err);
    alert("Could not open that invite link.");
  }
}

async function init() {
  try {
    const profile = await chat.getProfile();
    hideBoot();
    if (!profile.username) { showOnboarding(); return; }
    S.profile = profile;
    S.settings.sounds = profile.sounds ?? true;
    S.settings.notifications = profile.notifications ?? true;
    S.settings.linkPreview = profile.linkPreview ?? true;
    await loadRooms();
    cleanupStaleSelfEntries();
    showApp();
    connectGlobalSSE();
    getDraftDriveUrl().then(() => saveDrafts()).catch(() => {});
    await consumeInvite();
  } catch (err) {
    console.error("Init error:", err);
    hideBoot();
    showOnboarding();
  }
}

let _roomsLoaded = false;
async function loadRooms() {
  const prevRooms = _roomsLoaded ? S.rooms : null;
  const data = await chat.getRooms();
  S.peerProfiles = data.peerProfiles || {};
  takePresenceLists(data.onlinePeers, data.idlePeers);
  S.pendingDMs = data.pendingDMs || {};
  S.blockedPeers = data.blockedPeers || [];
  const next = {};
  for (const r of data.rooms) {
    next[r.roomKey] = r;
    if (prevRooms?.[r.roomKey]) {
      next[r.roomKey].unreadCount = prevRooms[r.roomKey].unreadCount || 0;
      next[r.roomKey].unreadMentions = prevRooms[r.roomKey].unreadMentions || 0;
    }
  }
  S.rooms = next;
  _roomsLoaded = true;
  // Every move, not only the open room's: one that came while this page was
  // closed takes its draft and the saved room along, so the page opens there.
  if (data.movedRooms && Object.keys(data.movedRooms).length) followMovedRooms(data.movedRooms);
}

// A room that moved to a new key when its creator removed somebody: the page
// goes on in the room it went to, with what was being typed. See
// lib/room-move.js.
function followMovedRooms(movedRooms) {
  for (const [from, to] of Object.entries(movedRooms || {})) {
    const draft = loadDraft(from);
    if (draft) { saveDraft(to, draft); saveDraft(from, ""); }
    const reply = replyTargets.get(from);
    const replyId = reply?.id || storedReplyId(from);
    if (replyId) {
      if (reply) replyTargets.set(to, reply);
      replyTargets.delete(from);
      storeReplyId(to, replyId);
      storeReplyId(from, "");
    }
    try {
      if (localStorage.getItem(ACTIVE_ROOM_KEY) === from) localStorage.setItem(ACTIVE_ROOM_KEY, to);
    } catch {}
    if (S.activeRoom !== from || !S.rooms[to]) continue;
    const input = $("message-input");
    if (input?.value) saveDraft(to, input.value);
    // Not the old room's draft any more, so openRoom does not keep it there.
    S.activeRoom = null;
    openRoom(to);
  }
}

function cleanupStaleSelfEntries() {
  const myId = S.profile?.id;
  if (!myId) return;
  const myAvatar = S.profile?.avatar;
  for (const room of Object.values(S.rooms)) {
    if (!room.members?.[myId]) continue;
    for (const [id, m] of Object.entries(room.members)) {
      if (id === myId || S.onlinePeers.has(id)) continue;
      const peerAvatar = S.peerProfiles[id]?.avatar || m.avatar;
      if (myAvatar && peerAvatar && myAvatar === peerAvatar) {
        delete room.members[id];
      }
    }
  }
}

function showOnboarding() {
  $("onboarding")?.removeAttribute("hidden");
  $("app")?.setAttribute("hidden", "");
}

$("onboard-submit")?.addEventListener("click", async () => {
  initAudio();
  const username = validateUsernameOrAlert($("onboard-username").value);
  if (!username) return;
  const btn = $("onboard-submit");
  const prevLabel = btn?.textContent ?? "Get Started";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Loading…";
  }
  try {
    if (PRE_JOINED_ROOM_KEY && !/^0+$/.test(PRE_JOINED_ROOM_KEY)) {
      await chat.joinRoom(PRE_JOINED_ROOM_KEY).catch(() => {});
      await loadRooms();
      const lower = username.toLowerCase();
      const profileTaken = Object.values(S.peerProfiles).some(p => p.username?.toLowerCase() === lower);
      const preRoom = S.rooms[PRE_JOINED_ROOM_KEY];
      const memberTaken = preRoom && Object.values(preRoom.members || {}).some(m => m.username?.toLowerCase() === lower);
      if (profileTaken || memberTaken) {
        alert("Username is already taken. Please choose a different one.");
        return;
      }
    }
    const { profile } = await chat.saveProfile({ username, bio: $("onboard-bio").value.trim() });
    S.profile = profile;
    S.settings.sounds = profile.sounds ?? true;
    S.settings.notifications = profile.notifications ?? true;
    S.settings.linkPreview = profile.linkPreview ?? true;
    await loadRooms();
    if (PRE_JOINED_ROOM_KEY && S.rooms[PRE_JOINED_ROOM_KEY]) {
      S.rooms[PRE_JOINED_ROOM_KEY].lastMessage = null;
    }
    showApp();
    connectGlobalSSE();
    await consumeInvite();
  } catch (err) {
    alert(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  }
});

// Your picture and name at the top of the chats, with this device's label:
// what everyone else sees. A click on them shows your profile.
function renderOwnProfile() {
  if (!S.profile) return;
  const name = S.profile.displayName || S.profile.username || "";
  $("sidebar-avatar").src = avatar(S.profile.username, 32, S.profile.avatar);
  $("sidebar-username").textContent = name;
  $("sidebar-profile")?.setAttribute("aria-label", name ? `Your profile, ${name}` : "Your profile");
}

$("sidebar-profile")?.addEventListener("click", () => {
  if (!S.profile?.id) return;
  showUserInfo(S.profile.id, S.profile.displayName || S.profile.username, { roomKey: null });
});

function showApp() {
  $("onboarding")?.setAttribute("hidden", "");
  $("app")?.removeAttribute("hidden");
  renderOwnProfile();
  renderRoomList();
  initAudio();
  resizeMessageField();
  try {
    const savedRoom = localStorage.getItem(ACTIVE_ROOM_KEY);
    if (savedRoom && S.rooms[savedRoom]) {
      openRoom(savedRoom);
    }
  } catch {}
}

function resizeMessageField() {
  const el = $("message-input");
  if (!el || el.tagName !== "TEXTAREA") return;
  const maxPx = 140;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, maxPx) + "px";
  el.style.overflowY = el.scrollHeight > maxPx ? "auto" : "hidden";
}

function renderRoomList() {
  // One place, so the count cannot drift from what is actually waiting: every
  // path that accepts, declines, blocks or loads rooms ends up here.
  renderRequestsButton();
  const list = $("room-list");
  list.innerHTML = "";
  const query = homeQuery();
  const sorted = Object.values(S.rooms).sort((a, b) => {
    if (a.isPinned && !b.isPinned) return -1;
    if (!a.isPinned && b.isPinned) return 1;
    return (b.lastMessage?.timestamp || b.createdAt || 0) - (a.lastMessage?.timestamp || a.createdAt || 0);
  });
  const drafts = loadDrafts();
  if (query) renderHomeSearch(list, sorted, query, drafts);
  else for (const r of sorted) list.appendChild(makeRoomEl(r, null, drafts));
  updateTabTitle();
}

/**
 * Searching from the chat list, as other messengers do: the chats whose name
 * matches, then messages from every chat. The page holds only the chats opened
 * since it loaded, so the backend reads the history kept on this computer
 * (search-messages in p2p.js). Nothing is asked of anyone else.
 */

// The last answer: what it was for, the messages found, and whether the search
// failed. It stays on screen while the next words are searched for.
const homeSearch = { query: "", results: [], failed: false, activeId: "" };
let homeSearchTimer = null;
let homeSearchRunning = false;

function homeQuery() {
  return searchQuery($("room-search")?.value || "");
}

function scheduleHomeSearch() {
  clearTimeout(homeSearchTimer);
  const query = homeQuery();
  if (!query) Object.assign(homeSearch, { query: "", results: [], failed: false, activeId: "" });
  renderRoomList();
  if (query) homeSearchTimer = setTimeout(runHomeSearch, 200);
}

// One search at a time. Words typed while one runs are searched for when it
// ends, and only the answer for what the box says now is kept.
async function runHomeSearch() {
  if (homeSearchRunning) return;
  homeSearchRunning = true;
  try {
    for (let query = homeQuery(); query && query !== homeSearch.query; query = homeQuery()) {
      let results = [];
      let failed = false;
      try {
        results = (await chat.searchMessages(query)).results || [];
      } catch (err) {
        console.warn("[chat] Search:", err);
        failed = true;
      }
      if (homeQuery() === query) Object.assign(homeSearch, { query, results, failed });
    }
  } finally {
    homeSearchRunning = false;
  }
  renderRoomList();
}

function renderHomeSearch(list, rooms, query, drafts) {
  const matcher = queryMatcher(query);
  const chats = rooms.filter((r) => roomMatchesQuery(r, query));
  if (chats.length) {
    list.appendChild(searchHeading("Chats"));
    for (const r of chats) list.appendChild(makeRoomEl(r, matcher, drafts));
  }
  const answered = homeSearch.query === query;
  const hits = homeSearch.results.filter((hit) => S.rooms[hit.roomKey]);
  if (hits.length) {
    list.appendChild(searchHeading("Messages"));
    for (const hit of hits) list.appendChild(makeSearchHitEl(hit));
  }
  if (!answered && !hits.length) list.appendChild(searchNote("Searching messages…"));
  else if (answered && homeSearch.failed) list.appendChild(searchNote("Messages could not be searched."));
  else if (answered && !chats.length && !hits.length) list.appendChild(searchNote("No chats or messages found."));
}

function searchHeading(text) {
  return Object.assign(document.createElement("div"), { className: "search-heading", textContent: text });
}

function searchNote(text) {
  return Object.assign(document.createElement("p"), { className: "search-note muted small", textContent: text });
}

// Text with what was searched for picked out.
function markMatch(text, matcher) {
  const found = findMatch(text, matcher);
  if (!found) return esc(text);
  return esc(text.slice(0, found.start)) + `<mark>${esc(text.slice(found.start, found.end))}</mark>` + esc(text.slice(found.end));
}

// A message the search found: the chat it is in, who sent it, the words around
// what was found, and when. A file shows by its name. A click opens the chat
// at the message.
function makeSearchHitEl(hit) {
  const room = S.rooms[hit.roomKey];
  const name = room.name || hit.roomKey.slice(0, 8) + "...";
  const sender = isOwnId(hit.sender) ? "You" : (S.peerProfiles[hit.sender]?.username || hit.senderName || hit.sender);
  const { before = "", match = "", after = "" } = hit.snippet || {};
  const el = document.createElement("div");
  const opened = homeSearch.activeId === `${hit.roomKey}:${hit.id}` && S.activeRoom === hit.roomKey;
  el.className = "room-item search-hit" + (opened ? " active" : "");
  el.innerHTML = `
    <img class="room-avatar" src="${esc(avatar(name, 36, room.avatar))}" alt="" />
    <div class="room-info">
      <span class="room-name">${esc(name)}</span>
      <span class="room-preview search-snippet"><span class="search-sender">${esc(sender)}:</span> ${esc(before)}<mark>${esc(match)}</mark>${esc(after)}</span>
    </div>
    <div class="room-meta"><span class="room-time" data-time="${Number(hit.timestamp) || 0}" data-time-kind="found">${esc(searchTimeLabel(hit.timestamp))}</span></div>
  `;
  el.addEventListener("click", () => openFoundMessage(hit));
  return el;
}

// The chat a found message is in, opened at the message, which is picked out
// for a moment. The search stays, so the next one is a click away.
async function openFoundMessage(hit) {
  homeSearch.activeId = `${hit.roomKey}:${hit.id}`;
  if (S.activeRoom !== hit.roomKey) {
    await openRoom(hit.roomKey);
  } else {
    // Searching inside the chat may be hiding it.
    if (messageSearchQuery.trim()) closeMessageSearchPanel();
    renderRoomList();
  }
  if (S.activeRoom !== hit.roomKey) return;
  // After the frame where the chat is put at its newest message.
  await new Promise((resolve) => requestAnimationFrame(resolve));
  showMessage(hit.id);
}

function showMessage(id) {
  const container = $("messages");
  const el = container?.querySelector(`.message[data-msg-id="${CSS.escape(String(id))}"]`);
  if (!el) return false;
  holdInView(container, el);
  // From the start again when it is still picked out from a click before.
  el.classList.remove("msg-found");
  void el.offsetWidth;
  el.classList.add("msg-found");
  setTimeout(() => el.classList.remove("msg-found"), 2600);
  return true;
}

function resetMessageSearch() {
  messageSearchQuery = "";
  const inp = $("message-search");
  const panel = $("chat-message-search-panel");
  const btn = $("chat-search-btn");
  if (inp) inp.value = "";
  if (panel) panel.hidden = true;
  if (btn) {
    btn.classList.remove("active");
    btn.setAttribute("aria-expanded", "false");
  }
}

function closeMessageSearchPanel() {
  const hadFilter = messageSearchQuery.trim() !== "";
  resetMessageSearch();
  if (hadFilter && S.activeRoom) renderMessages(S.activeRoom);
}

function openMessageSearchPanel() {
  const panel = $("chat-message-search-panel");
  const btn = $("chat-search-btn");
  const inp = $("message-search");
  if (!panel || !btn) return;
  panel.hidden = false;
  btn.classList.add("active");
  btn.setAttribute("aria-expanded", "true");
  messageSearchQuery = inp?.value || "";
  queueMicrotask(() => inp?.focus());
  if (S.activeRoom) renderMessages(S.activeRoom);
}

function toggleMessageSearchPanel() {
  const panel = $("chat-message-search-panel");
  if (!panel) return;
  if (panel.hidden) openMessageSearchPanel();
  else closeMessageSearchPanel();
}

// matcher, when the list is a search: the part of the name it found is picked
// out. drafts: each chat's unsent words, read once for the whole list.
function makeRoomEl(r, matcher, drafts) {
  const el = document.createElement("div");
  el.className = "room-item" + (S.activeRoom === r.roomKey ? " active" : "") + (r.unreadCount > 0 ? " unread" : "");
  el.dataset.key = r.roomKey;

  // A file reads as its name, or as a photo or video. See lib/message-preview.js.
  const preview = r.lastMessage
    ? previewLine(r.lastMessage, isOwnId(r.lastMessage.sender))
    : "No messages yet";
  // Words typed and not sent show in its place, as in other chat apps, until
  // they are sent or cleared. The open chat has them in its message box.
  const draft = S.activeRoom === r.roomKey ? "" : draftPreview(drafts[r.roomKey]);
  const name = r.name || r.roomKey.slice(0, 8) + "...";

  el.innerHTML = `
    <img class="room-avatar" src="${esc(avatar(r.name, 36, r.avatar))}" />
    <div class="room-info">
      <span class="room-name">${matcher ? markMatch(name, matcher) : esc(name)}</span>
      <span class="room-preview">${draft ? `<span class="room-draft">Draft:</span> ${esc(draft)}` : esc(preview.slice(0, 60))}</span>
    </div>
    <div class="room-meta">
      <span class="room-time"${r.lastMessage ? ` data-time="${Number(r.lastMessage.timestamp) || 0}"` : ""}>${r.lastMessage ? formatTime(r.lastMessage.timestamp) : ""}</span>
      <span class="room-state">
        ${r.unreadMentions > 0 ? `<span class="badge" title="${r.unreadMentions} unread mention${r.unreadMentions === 1 ? "" : "s"}">${r.unreadMentions} @</span>` : ""}
        ${r.unreadCount > 0 ? `<span class="badge${r.isMuted ? " badge-muted" : ""}" title="${r.unreadCount} unread message${r.unreadCount === 1 ? "" : "s"}">${r.unreadCount}</span>` : ""}
        ${r.isMuted ? '<img src="./assets/svg/mute.svg" class="room-icon" alt="Muted" title="Muted" />' : ""}
        ${r.isPinned ? '<img src="./assets/svg/pin.svg" class="room-icon" alt="Pinned" title="Pinned" />' : ""}
      </span>
    </div>
    <button type="button" class="room-dots" title="Options" aria-label="Options"><span class="icon icon-dots"></span></button>
  `;

  el.querySelector(".room-dots").addEventListener("click", (e) => {
    e.stopPropagation();
    showCtxMenu(e, r.roomKey);
  });
  el.addEventListener("click", () => openRoom(r.roomKey));
  return el;
}

function refreshRoomHeader(key) {
  let tries = 0;
  const poll = setInterval(async () => {
    if (tries++ >= 20 || S.activeRoom !== key) { clearInterval(poll); return; }
    try {
      await loadRooms();
      // Another chat may be open by now, and this name and picture are not its.
      if (S.activeRoom !== key) { clearInterval(poll); return; }
      const room = S.rooms[key];
      if (room && room.name && room.name !== key.slice(0, 8) + "...") {
        renderRoomList();
        $("chat-room-name").textContent = room.name;
        $("chat-room-avatar").src = avatar(room.name, 32, room.avatar);
        clearInterval(poll);
      }
    } catch {}
  }, 1500);
}

// focus: the chat was just opened, so the message box takes the focus. It also
// does when it opens up for typing, a request accepted say, but not on every
// refresh: the room's own asked every two seconds after it opened, and pulled
// the focus out of the emoji search mid-word.
function applyDMComposerGate(roomKey, { focus = false } = {}) {
  if (S.activeRoom !== roomKey) return;
  const room = S.rooms[roomKey];
  const messageInput = $("message-input");
  const sendBtn = $("send-btn");
  if (!room || !messageInput || !sendBtn) return;
  const banner = $("dm-blocked-banner");
  const blockedByPeer = !!(room.isDM && room.blockedByPeer);
  const blockedByMe = !!(room.isDM && room.dmWith && isPeerBlocked(room.dmWith));
  // The other person left the chat, so nothing sent here would reach them.
  const leftByPeer = !!(room.isDM && room.leftByPeer && !blockedByPeer && !blockedByMe);
  const leftName = room.leftByName || room.name || "This person";
  const declined = !!(room.isDM && room.rejected && !blockedByPeer && !blockedByMe && !leftByPeer);

  // Messaging someone offline is allowed. There is no server holding the
  // message, so it only moves while both sides are running.
  const offlineNote = $("dm-offline-note");
  if (offlineNote) {
    const peerOffline = !!(room.isDM && room.dmWith && !blockedByPeer && !blockedByMe && !leftByPeer && !declined &&
      dmPresence(room) === "offline");
    offlineNote.style.display = peerOffline ? "" : "none";
    if (peerOffline) {
      const peerName = S.peerProfiles[room.dmWith]?.username || room.name || room.dmWith;
      offlineNote.textContent =
        `${peerName} is offline. Your message arrives the next time you are both online, so keep PeerSky running.`;
    }
  }

  // Nothing sent from here would be passed on, so the composer says so rather
  // than letting messages go nowhere.
  const removed = !!room.removedByCreator;
  if (banner) {
    banner.style.display = removed || blockedByPeer || blockedByMe || leftByPeer || declined ? "" : "none";
    banner.textContent = removed
      ? `You were removed from this room by ${room.createdByName || "whoever made it"}.`
      : blockedByMe
        ? "You blocked this person. Unblock them in Settings to message them again."
        : leftByPeer
          ? `${leftName} left this chat.`
          : declined
            ? `${room.name || "This person"} declined your message request. Open their profile and press Message to ask again.`
            : "This person blocked your direct messages. Open their profile and press Message to ask again.";
  }
  if (removed) {
    messageInput.disabled = true;
    messageInput.placeholder = "You were removed from this room.";
    sendBtn.disabled = true;
  } else if (blockedByPeer || blockedByMe) {
    messageInput.disabled = true;
    messageInput.placeholder = blockedByMe ? "You blocked this person." : "This person blocked your direct messages.";
    sendBtn.disabled = true;
  } else if (leftByPeer) {
    messageInput.disabled = true;
    messageInput.placeholder = `${leftName} left this chat.`;
    sendBtn.disabled = true;
  } else if (declined) {
    messageInput.disabled = true;
    messageInput.placeholder = `${room.name || "This person"} declined your message request.`;
    sendBtn.disabled = true;
  } else if (room.isDM && (S.pendingDMs?.[roomKey] || room.pendingAcceptance)) {
    messageInput.disabled = true;
    messageInput.placeholder = "Waiting for the other peer to accept your message request...";
    sendBtn.disabled = true;
  } else {
    const opened = messageInput.disabled;
    messageInput.disabled = false;
    messageInput.placeholder = "Type a message…";
    sendBtn.disabled = false;
    if (focus || opened) queueMicrotask(() => focusMessageInput());
  }
  // A file is a message too, and was uploaded only to be refused.
  const attachBtn = $("attach-btn");
  if (attachBtn) attachBtn.disabled = messageInput.disabled;
}

// Every openRoom call takes a ticket. The awaits below (setActive, markRead,
// getHistory) can outlive the click that started them, so on a slow device a
// stale response would render the previous room's messages into the pane the
// user is already looking at. Anything that resumes on an old ticket bails.
let openRoomTicket = 0;
let roomSyncTimer = null;

async function openRoom(roomKey) {
  const ticket = ++openRoomTicket;
  if (roomSyncTimer) { clearInterval(roomSyncTimer); roomSyncTimer = null; }
  // Picking belongs to the room it started in.
  stopSelecting({ render: false });
  const prevRoom = S.activeRoom;
  if (prevRoom && prevRoom !== roomKey) {
    decryptedUrls.revokeRoom(prevRoom);
    const input = $("message-input");
    if (input) saveDraft(prevRoom, input.value);
  }
  S.activeRoom = roomKey;
  try { localStorage.setItem(ACTIVE_ROOM_KEY, roomKey); } catch {}
  const room = S.rooms[roomKey];
  if (!room) return;

  resetMessageSearch();
  // The reply that goes with this room's draft, or none.
  showReplyBar(replyTargets.get(roomKey) || null);

  // Capture unread state before clearing for "New Messages" divider
  const hasUnread = (room.unreadCount || 0) > 0;
  const lastReadTs = hasUnread ? (room.lastReadTs || 0) : 0;

  $("chat-empty").style.display = "none";
  $("chat-active").style.display = "flex";
  showChats(false);
  $("chat-room-avatar").src = avatar(room.name, 32, room.avatar);
  $("chat-room-name").textContent = room.name || roomKey.slice(0, 8) + "...";
  showRoomStatus(roomKey);
  $("messages").innerHTML = "";

  applyDMComposerGate(roomKey, { focus: true });

  const _draftInput = $("message-input");
  if (_draftInput) { _draftInput.value = loadDraft(roomKey); resizeMessageField(); }

  room.unreadCount = 0;
  room.unreadMentions = 0;
  renderRoomList();
  updateTabTitle();

  await chat.setActive(roomKey);
  await chat.markRead(roomKey);
  if (ticket !== openRoomTicket) return;

  try {
    const { messages } = await chat.getHistory(roomKey);
    const merged = mergeWithHistory(S.messages[roomKey], messages || []);
    S.messages[roomKey] = extractReactions(roomKey, merged);
    if (ticket !== openRoomTicket) return;
    renderMessages(roomKey, true, lastReadTs);
    restoreStoredReply(roomKey);

    const _roomNow = S.rooms[roomKey];
    if (_roomNow?.name && _roomNow.name !== roomKey.slice(0, 8) + "...") {
      $("chat-room-name").textContent = _roomNow.name;
      $("chat-room-avatar").src = avatar(_roomNow.name, 32, _roomNow.avatar);
    }
    applyDMComposerGate(roomKey, { focus: true });

    let retries = 0;
    const syncCheck = setInterval(async () => {
      if (ticket !== openRoomTicket || S.activeRoom !== roomKey || !S.rooms[roomKey] || retries++ >= 20) { clearInterval(syncCheck); return; }
      try {
        const _r = S.rooms[roomKey];
        const headerName = $("chat-room-name")?.textContent || "";
        const isPlaceholder = !_r?.name || _r.name === roomKey.slice(0, 8) + "...";
        const isMissingInfo = !_r?.bio && !_r?.avatar;

        if (isPlaceholder || isMissingInfo || headerName === roomKey.slice(0, 8) + "...") {
          await chat.requestMeta(roomKey).catch(() => {});
          const { rooms } = await chat.getRooms();
          const fresh = rooms.find(r => r.roomKey === roomKey);
          if (fresh) {
            Object.assign(S.rooms[roomKey], fresh);
            if (ticket !== openRoomTicket || S.activeRoom !== roomKey) return;
            $("chat-room-name").textContent = fresh.name || roomKey.slice(0, 8) + "...";
            $("chat-room-avatar").src = avatar(fresh.name, 32, fresh.avatar);
            renderRoomList();
            applyDMComposerGate(roomKey);
          }
        } else if (headerName !== _r.name) {
          $("chat-room-name").textContent = _r.name;
          $("chat-room-avatar").src = avatar(_r.name, 32, _r.avatar);
        }
        const { messages: freshMsgs } = await chat.getHistory(roomKey);
        // getHistory can outlast the click that moved to another room.
        if (ticket !== openRoomTicket || S.activeRoom !== roomKey) return;
        const bufLen = (S.messages[roomKey] || []).length;
        const msgContainer = $("messages");
        const domCount = msgContainer ? msgContainer.querySelectorAll(".message, .system-msg").length : 0;
        // Counted the way the buffer is counted. The raw history carries
        // reactions and empty entries that never reach the pane, and comparing
        // against those made every room with a reaction in it rebuild itself
        // every two seconds, which is what made the pictures blink.
        const freshCount = (freshMsgs || []).filter(chatMessageRenders).length;
        if (freshMsgs && shouldRerenderMessages({
          freshCount,
          bufferedCount: bufLen,
          domCount,
          searching: Boolean(messageSearchQuery.trim()),
        })) {
          S.messages[roomKey] = extractReactions(roomKey, mergeWithHistory(S.messages[roomKey], freshMsgs));
          renderMessages(roomKey, false);
        }
      } catch {}
    }, 2000);
    roomSyncTimer = syncCheck;
  } catch (err) {
    console.error("History load error:", err);
    S.messages[roomKey] = extractReactions(roomKey, mergeWithHistory(S.messages[roomKey], []));
  }
}

// A file is found by its name, not by the address it is kept at.
function messageMatchesSearch(m, q) {
  if (!q) return true;
  if (m.type === "system") return (systemText(m) || "").toLowerCase().includes(q);
  return searchableText(m).toLowerCase().includes(q);
}

function renderMessages(roomKey, scrollToBottom = true, lastReadTs = 0) {
  // One pane, and every caller reaches this after an await. A render for a room
  // that was left while its history was loading used to paint that room's
  // messages over the one now open, which is how clicking a direct message
  // could show the group you just came from.
  if (S.activeRoom && roomKey !== S.activeRoom) return;
  const container = $("messages");
  const savedScroll = container.scrollTop;
  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  const loadedMedia = collectLoadedMedia(container.querySelectorAll(".msg-file-img"));
  // A message with the focus keeps it, so a keyboard is not sent back to the
  // top of the page when the chat is drawn again.
  const keptFocus = focusedMessage(container);
  container.innerHTML = "";
  const dz = document.createElement("div");
  dz.id = "dropzone";
  dz.className = "dropzone";
  dz.style.display = "none";
  dz.textContent = "Drop file here";
  container.appendChild(dz);
  const q = messageSearchQuery.trim().toLowerCase();
  let msgs = S.messages[roomKey] || [];
  if (q) msgs = msgs.filter((m) => messageMatchesSearch(m, q));
  // A search that finds nothing says so, rather than leaving the chat looking
  // empty.
  if (q && !msgs.length) {
    const none = document.createElement("div");
    none.className = "system-msg";
    none.textContent = "No messages found";
    container.appendChild(none);
  }
  let lastDateLabel = "";
  let unreadDividerInserted = false;
  for (const m of msgs) {
    if (m.type === "system") {
      if (!chatMessageRenders(m)) continue;
      const el = document.createElement("div");
      el.className = "system-msg";
      el.textContent = systemText(m);
      container.appendChild(el);
      continue;
    }
    if (!chatMessageRenders(m)) continue;
    if (!unreadDividerInserted && lastReadTs && m.timestamp && m.timestamp > lastReadTs) {
      const divider = document.createElement("div");
      divider.className = "unread-divider";
      divider.id = "unread-divider";
      divider.textContent = "New Messages";
      container.appendChild(divider);
      unreadDividerInserted = true;
    }
    const label = dateLabelFor(m.timestamp);
    if (label !== lastDateLabel) {
      lastDateLabel = label;
      const sep = document.createElement("div");
      sep.className = "date-separator";
      sep.dataset.time = String(Number(m.timestamp) || 0);
      sep.dataset.timeKind = "day";
      sep.textContent = label;
      container.appendChild(sep);
    }
    m.roomKey = m.roomKey || roomKey;
    const el = makeMsgEl(m);
    groupWithPrevious(container.lastElementChild, el);
    container.appendChild(el);
  }
  // Before the scroll is set, so the pane already has its pictures' heights.
  restoreLoadedMedia(container.querySelectorAll(".msg-file-img, [data-large-type]"), loadedMedia);
  if (keptFocus) focusMessage(keptFocus, { preventScroll: true });
  if (scrollToBottom) {
    const divider = document.getElementById("unread-divider");
    // Only when the unread run starts above the last screenful. Two new
    // messages are already in view at the bottom, and going to the divider for
    // those reads as being pulled up away from the newest one.
    if (divider && shouldScrollToUnread({
      dividerTop: divider.offsetTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
    })) {
      requestAnimationFrame(() => { divider.scrollIntoView({ block: "start" }); });
    } else {
      stickToBottom(container);
    }
  } else if (wasAtBottom) {
    stickToBottom(container);
  } else {
    requestAnimationFrame(() => { container.scrollTop = savedScroll; });
  }
}

function mergeWithHistory(existing, incoming) {
  const incomingIds = new Set((incoming || []).filter(m => m.id).map(m => m.id));
  const extra = (existing || []).filter(m => m.id && !incomingIds.has(m.id));
  const combined = [...(incoming || []), ...extra];
  combined.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return combined;
}

const presenceHold = createPresenceHold();
let presenceTimer = null;

// Every list of who is here comes through this. A list made mid-redial would
// otherwise undo the hold: the room list's refresh took the server's lists as
// they were, and somebody between connections went grey or green and back.
function takePresenceLists(onlineIds, idleIds) {
  for (const id of onlineIds || []) presenceHold.online(id);
  const shown = presenceWithHeld({
    online: onlineIds || [],
    idle: idleIds || [],
    held: presenceHold.heldIds(),
    wasIdle: S.idlePeers,
  });
  S.onlinePeers = shown.online;
  S.idlePeers = shown.idle;
  schedulePresencePrune();
}

// Nothing else fires when a held peer finally drops off, so without this the
// count would stay as it was until some unrelated event moved it.
function schedulePresencePrune() {
  if (presenceTimer) return;
  const expiresAt = presenceHold.nextExpiryAt();
  if (expiresAt === null) return;

  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    const dropped = presenceHold.prune();
    if (dropped.length) {
      for (const peerId of dropped) S.onlinePeers.delete(peerId);
      updateRoomPeerCount(S.activeRoom);
      renderRoomList();
      applyDMComposerGate(S.activeRoom);
      for (const peerId of dropped) refreshPresence(peerId);
    }
    schedulePresencePrune();
  }, Math.max(0, expiresAt - Date.now()));
}

function roomOnlineCount(roomKey) {
  const room = S.rooms[roomKey];
  if (!room) return 0;
  if (room.isDM) return (room.dmWith && dmPresence(room) !== "offline") ? 1 : 0;
  return Object.keys(room.members || {}).filter(id => (id === S.profile?.id) || S.onlinePeers.has(id)).length;
}

function updateRoomPeerCount(roomKey) {
  if (roomKey !== S.activeRoom) return;
  showRoomStatus(roomKey);
}

// A direct message says how the other person is, as the phone does: online,
// away or offline. A group counts who is online.
function showRoomStatus(roomKey) {
  const room = S.rooms[roomKey];
  const el = $("chat-room-peers");
  if (!el) return;
  if (room?.isDM && room.dmWith) {
    const presence = dmPresence(room);
    el.textContent = PRESENCE_LABELS[presence];
    el.dataset.presence = presence;
    return;
  }
  delete el.dataset.presence;
  const c = roomOnlineCount(roomKey);
  el.textContent = `${c} peer${c !== 1 ? "s" : ""}`;
}

function previewCardHost(preview) {
  if (!preview) return "";
  if (typeof preview.host === "string" && preview.host) return preview.host;
  const url = typeof preview.url === "string" ? preview.url : "";
  if (!/^https?:\/\//i.test(url)) return "";
  try { return new URL(url).hostname; } catch { return ""; }
}

function makePreviewCard(preview) {
  if (!preview || typeof preview !== "object") return null;
  const host = previewCardHost(preview);
  const title = typeof preview.title === "string" ? preview.title.trim() : "";
  const description = typeof preview.description === "string" ? preview.description.trim() : "";
  const assessment = assessLink(preview.url);
  const warning = describeLinkRisk(assessment);
  // A scam link often has no metadata to show, which is the moment the warning
  // is worth most. Keep the card in that case so there is something to read.
  if (!host && !title && !description && !warning) return null;
  const url = typeof preview.url === "string" && /^https?:\/\//i.test(preview.url) ? preview.url : "#";
  const card = document.createElement("a");
  card.className = "link-preview";
  if (warning) card.classList.add(assessment.level === LINK_SUSPICIOUS ? "lp-unsafe" : "lp-opaque");
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  card.href = url;
  const parts = [];
  if (warning) parts.push(`<span class="lp-warn">${esc(warning)}</span>`);
  if (host) parts.push(`<span class="lp-host">${esc(host)}</span>`);
  if (title) parts.push(`<span class="lp-title">${esc(title)}</span>`);
  if (description) parts.push(`<span class="lp-desc">${esc(description)}</span>`);
  card.innerHTML = parts.join("");
  return card;
}

// Previews can be off, or the fetch can fail, and neither makes the link any
// safer. Say it plainly when there is no card to hang the warning on.
function makeLinkWarningNote(text) {
  const assessment = assessLink(extractFirstLink(text));
  const warning = describeLinkRisk(assessment);
  if (!warning) return null;
  const note = document.createElement("div");
  note.className = `link-warning ${assessment.level === LINK_SUSPICIOUS ? "lp-unsafe" : "lp-opaque"}`;
  note.textContent = warning;
  return note;
}

// Joins a message to the one shown just before it when they are back to back
// from one person (lib/message-groups.js). Anything shown between them, such as
// a notice or a date, keeps them apart. A time is left off only when the next
// message in the group shows the same one.
function groupWithPrevious(prev, el) {
  if (!prev?.classList.contains("message")) return;
  const of = (node) => ({ sender: node.dataset.sender, ts: Number(node.dataset.ts) });
  if (!joinsGroup(of(prev), of(el))) return;
  prev.classList.add("msg-followed");
  el.classList.add("msg-grouped");
  const time = (node) => node.querySelector(":scope > .msg-time")?.textContent;
  if (time(prev) === time(el)) prev.classList.add("msg-same-time");
}

function makeMsgEl(msg) {
  const self = isOwnId(msg.sender);
  const el = document.createElement("div");
  el.className = `message ${self ? "msg-right" : "msg-left"}`;
  el.dataset.msgId = msg.id || "";
  el.dataset.sender = self ? "self" : (msg.sender || "");
  el.dataset.ts = String(Number(msg.timestamp) || 0);

  const displayName = self ? "You" : (S.peerProfiles[msg.sender]?.username || msg.senderName || msg.sender);

  if (!self) {
    const hdr = document.createElement("div");
    hdr.className = "msg-header";
    const peerAvatar = S.peerProfiles[msg.sender]?.avatar || null;
    hdr.innerHTML = `<img class="msg-avatar" src="${esc(avatar(displayName, 20, peerAvatar))}" /><span class="msg-sender">${esc(displayName)}</span>`;
    hdr.addEventListener("click", () => showUserInfo(msg.sender, displayName));
    el.appendChild(hdr);
  }

  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  // Reached by Tab, so a keyboard gets to React, Reply and More, which come
  // to the message with the focus. A screen reader says who sent it and when,
  // then its words.
  bubble.tabIndex = 0;
  bubble.setAttribute("role", "article");
  bubble.setAttribute("aria-label", messageLabel(displayName, msg.timestamp));

  if (msg.forwarded) {
    const forwarded = document.createElement("div");
    forwarded.className = "msg-forwarded";
    forwarded.textContent = "Forwarded";
    bubble.appendChild(forwarded);
  }

  if (msg.replyTo) {
    const quote = document.createElement("div");
    quote.className = "msg-reply-quote";
    const quoteText = replyDisplayText(msg.replyTo);
    quote.innerHTML = `<div class="reply-author">${esc(msg.replyTo.sn || msg.replyTo.sender || "")}</div>${esc(quoteText.slice(0, 120)).replace(/\n/g, "<br>")}`;
    quote.addEventListener("click", () => scrollToMsg(msg.replyTo.id));
    bubble.appendChild(quote);
  }

  const textNode = document.createElement("div");
  textNode.className = "msg-bubble-body";
  textNode.id = `msg-body-${++msgBodyIds}`;
  textNode.innerHTML = linkify(msg.message, msg);
  wireCodeCopy(textNode);
  bubble.appendChild(textNode);
  bubble.setAttribute("aria-describedby", textNode.id);
  // A long text shows its first lines and Read more. Files and media are
  // never cut, so nothing sent is hidden behind it.
  if (isLongMessage(msg.message) && !textNode.querySelector("img, video, audio, iframe, .msg-file-attach, .large-media-placeholder")) {
    const key = msg.id || "";
    textNode.classList.add("msg-collapsible");
    textNode.classList.toggle("msg-collapsed", !(key && openedLongMessages.has(key)));
    const more = document.createElement("button");
    more.type = "button";
    more.className = "msg-read-more";
    more.setAttribute("aria-controls", textNode.id);
    const sync = () => {
      const open = !textNode.classList.contains("msg-collapsed");
      more.textContent = open ? "Show less" : "Read more";
      more.setAttribute("aria-expanded", String(open));
    };
    sync();
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = textNode.classList.toggle("msg-collapsed") === false;
      if (key) {
        if (open) openedLongMessages.add(key);
        else openedLongMessages.delete(key);
      }
      sync();
      if (!open) bubble.scrollIntoView({ block: "nearest" });
    });
    bubble.appendChild(more);
  }
  // A picture or video on its own gets a bubble that fits it.
  if (textNode.childElementCount === 1 && textNode.firstElementChild.matches(".msg-file-img") && !textNode.textContent.trim()) {
    bubble.classList.add("msg-bubble-media");
  }

  const previewCard = makePreviewCard(msg.preview);
  if (previewCard) bubble.appendChild(previewCard);
  else {
    const warningNote = makeLinkWarningNote(msg.message);
    if (warningNote) bubble.appendChild(warningNote);
  }

  msgOf.set(el, msg);

  bubble.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (selectMode) return;
    msgFocusBack = { el, id: String(msg.id || ""), btn: null };
    showMsgMenu(e, msg);
  });

  // While picking messages to forward, a click picks or drops the message, and
  // nothing in it opens: links, pictures and files wait until picking ends.
  if (selectMode) {
    el.classList.toggle("selected", selectedMsgIds.has(msg.id));
    el.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSelectedMsg(msg, el);
    }, true);
  }

  el.appendChild(bubble);

  const rk = S.activeRoom;
  const summary = getReactionSummary(rk, msg.id);
  if (summary.length) {
    const row = document.createElement("div");
    row.className = "msg-reactions";
    row.appendChild(renderReactionBubbles(rk, msg.id));
    el.appendChild(row);
  }

  const time = document.createElement("div");
  time.className = "msg-time";
  time.dataset.time = el.dataset.ts;
  time.textContent = formatTime(msg.timestamp);
  el.appendChild(time);

  el.addEventListener("dblclick", (e) => {
    if (e.target.closest("a, .msg-file-attach-open, .msg-file-attach-dl-btn, .msg-reply-quote, img, video, button, .msg-actions, .reaction-bubble, .large-media-placeholder")) return;
    setReply(msg);
  });

  return el;
}

// React, Reply and More (the message's menu), by the bubble of the message the
// pointer is over or the focus is on, as AI Chat shows its own. One row for
// the whole chat, moved to that message, so a long room carries no extra
// buttons for each message. Fixed words and icons only, nothing from the
// message.
const msgOf = new WeakMap();
let msgActionsAt = null;
// Where the focus goes back to when a picker or menu opened from a message
// closes: the row button that opened it, or else the message's bubble.
let msgFocusBack = null;
const msgActions = (() => {
  const bar = document.createElement("div");
  bar.className = "msg-actions";
  const add = (label, icon, run) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "msg-action-btn";
    b.title = label;
    b.setAttribute("aria-label", label);
    const i = document.createElement("span");
    i.className = `icon icon-${icon}`;
    b.appendChild(i);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const el = msgActionsAt;
      const msg = msgOf.get(el);
      if (msg) run(b, msg, el);
    });
    bar.appendChild(b);
  };
  add("React", "smile", (b, msg, el) => {
    msgFocusBack = { el, id: String(msg.id || ""), btn: b };
    showReactPicker(b, S.activeRoom, msg.id);
  });
  add("Reply", "reply", (b, msg) => setReply(msg));
  add("More", "dots", (b, msg, el) => {
    msgFocusBack = { el, id: String(msg.id || ""), btn: b };
    const r = b.getBoundingClientRect();
    showMsgMenu({ clientX: r.left, clientY: r.bottom + 4, target: b }, msg);
  });
  return bar;
})();

function showMsgActions(el) {
  if (el === msgActionsAt && el.contains(msgActions)) return;
  msgActionsAt = el;
  el.querySelector(":scope > .msg-bubble")?.appendChild(msgActions);
}

// The pointer takes the row to the message it is over, unless the keyboard
// is using the row where it is.
$("messages")?.addEventListener("mouseover", (e) => {
  const el = e.target.closest?.(".message");
  if (!el || !msgOf.has(el)) return;
  const active = document.activeElement;
  if (rowStays({ active, row: msgActions, holder: msgActionsAt, byKeyboard: active?.matches?.(":focus-visible") })) return;
  showMsgActions(el);
});
// Tab to a bubble brings the row with it, so the next Tabs are React, Reply
// and More. Shift+Tab goes back to the bubble, then to the message before.
$("messages")?.addEventListener("focusin", (e) => {
  const el = e.target.closest?.(".message");
  if (el && msgOf.has(el)) showMsgActions(el);
});

// The focus goes to a message: to the row button given, with the row moved
// there, or else to its bubble. Found again by its id after a redraw.
function focusMessage({ el, id, btn }, options) {
  const at = el?.isConnected ? el
    : (id ? $("messages")?.querySelector(`.message[data-msg-id="${CSS.escape(id)}"]`) : null);
  const bubble = at?.querySelector(":scope > .msg-bubble");
  if (!bubble) return;
  // The bubble first: the row shows, and so takes the focus, only on a
  // message that has it or is pointed at.
  bubble.focus(options);
  if (btn && !selectMode) {
    showMsgActions(at);
    btn.focus(options);
  }
}

function focusBackToMsg() {
  const back = msgFocusBack;
  msgFocusBack = null;
  if (back) focusMessage(back);
}

// The message with the focus, to give the focus back after a redraw.
function focusedMessage(container) {
  const active = document.activeElement;
  const el = active && container.contains(active) ? active.closest(".message") : null;
  if (!el?.dataset.msgId) return null;
  return { id: el.dataset.msgId, btn: msgActions.contains(active) ? active : null };
}

// In a message's picker or menu the arrow keys, Home and End move along it.
// Tab leaves it as from the button that opened it, on to the next one.
const shownItems = (popup) => [...popup.querySelectorAll("button")].filter((b) => b.style.display !== "none");
function popupKeys(e, popup, close) {
  if (e.key === "Tab") {
    close();
    focusBackToMsg();
    return;
  }
  const items = shownItems(popup);
  const to = stepTo(items.length, items.indexOf(document.activeElement), e.key);
  if (to < 0) return;
  e.preventDefault();
  items[to].focus();
}

function scrollToMsg(id) {
  if (id == null || id === "") return;
  const target = document.querySelector(`[data-msg-id="${CSS.escape(String(id))}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.style.outline = "2px solid var(--accent)";
  setTimeout(() => { target.style.outline = ""; }, 1500);
}

function showMsgMenu(e, msg) {
  const menu = $("msg-menu");
  menu._msg = msg;
  // A file downloads. Its text is only the address of its sealed copy, which
  // opens nothing, so there is no text to copy.
  const file = !!attachmentKind(msg.message, msg);
  menu.querySelector('[data-action="download"]').style.display = file ? "" : "none";
  menu.querySelector('[data-action="copy-msg"]').style.display = file ? "none" : "";
  // A link right-clicked in the text or its preview card copies its address,
  // from the href linkify made, not the words shown. See lib/link-copy.js.
  const link = file ? null : copyableLink(e.target?.closest?.(".msg-bubble-body a[href], a.link-preview[href]")?.getAttribute("href"));
  menu._link = link?.text || "";
  const copyLink = menu.querySelector('[data-action="copy-link"]');
  copyLink.style.display = link ? "" : "none";
  copyLink.textContent = link?.email ? "Copy Email Address" : "Copy Link";
  openMenuAt(menu, e.clientX, e.clientY);
  shownItems(menu)[0]?.focus();
}

$("msg-menu")?.addEventListener("keydown", (e) => popupKeys(e, $("msg-menu"), () => $("msg-menu").classList.remove("open")));
$("msg-menu")?.addEventListener("click", (e) => {
  const action = e.target.dataset.action;
  const menu = $("msg-menu");
  const msg = menu._msg;
  const menuRect = menu.getBoundingClientRect();
  menu.classList.remove("open");
  if (!action || !msg) return;
  // Chosen by keyboard, with no pointer to show anything at.
  const byKeyboard = e.detail === 0;
  if (action === "react") {
    const anchor = { getBoundingClientRect: () => ({ top: menuRect.top, left: menuRect.left, right: menuRect.right, bottom: menuRect.bottom }) };
    showReactPicker(anchor, S.activeRoom, msg.id);
  }
  if (action === "reply") setReply(msg);
  if (action === "copy-msg") copyText(msg.message);
  if (action === "copy-link" && menu._link) copyText(menu._link);
  if (action === "download") downloadAttachment(msg);
  if (action === "select") startSelecting(msg);
  if (action === "info") showMsgInfo(byKeyboard ? { clientX: menuRect.left, clientY: menuRect.top } : e, msg);
  // The focus goes back to the message, unless the choice took it on to the
  // reaction picker or the message box.
  if (byKeyboard && action !== "react" && action !== "reply") focusBackToMsg();
});

// Forwarding. Messages are picked in the open room, then sent on to another
// chat as new messages of yours, each marked as forwarded. Picked by id, so a
// message stays picked when the list redraws.
let selectMode = false;
const selectedMsgIds = new Set();

// Picking starts where the reader is, a search in the chat included, with the
// message picked from still in view.
function startSelecting(msg) {
  if (!S.activeRoom) return;
  selectMode = true;
  selectedMsgIds.clear();
  if (msg?.id && isForwardable(msg)) selectedMsgIds.add(msg.id);
  $("chat-active")?.classList.add("selecting");
  updateSelectBar();
  renderMessages(S.activeRoom, false);
  if (msg?.id) {
    requestAnimationFrame(() => {
      $("messages")?.querySelector(`.message[data-msg-id="${CSS.escape(String(msg.id))}"]`)?.scrollIntoView({ block: "nearest" });
    });
  }
}

function stopSelecting({ render = true } = {}) {
  if (!selectMode) return;
  selectMode = false;
  selectedMsgIds.clear();
  $("chat-active")?.classList.remove("selecting");
  updateSelectBar();
  if (render && S.activeRoom) renderMessages(S.activeRoom, false);
}

function toggleSelectedMsg(msg, el) {
  if (!msg?.id) return;
  if (selectedMsgIds.has(msg.id)) {
    selectedMsgIds.delete(msg.id);
  } else if (isForwardable(msg)) {
    selectedMsgIds.add(msg.id);
  } else {
    showForwardNote("Notices from the app cannot be forwarded.");
    return;
  }
  el.classList.toggle("selected", selectedMsgIds.has(msg.id));
  updateSelectBar();
}

function updateSelectBar() {
  const count = selectedMsgIds.size;
  const label = $("select-count");
  if (label) label.textContent = `${count} selected`;
  const forward = $("select-forward");
  if (forward) forward.disabled = count === 0;
}

function showForwardNote(text) {
  showModerationToast(text, { action: "note" });
}

function renderForwardList(query = "") {
  const list = $("forward-list");
  if (!list) return;
  const q = query.trim().toLowerCase();
  const rooms = Object.entries(S.rooms)
    .filter(([, room]) => !q || String(room.name || "").toLowerCase().includes(q))
    // Most recent first, as in the room list.
    .sort(([, a], [, b]) => (b.lastMessage?.timestamp || b.createdAt || 0) - (a.lastMessage?.timestamp || a.createdAt || 0));
  list.innerHTML = "";
  if (!rooms.length) {
    const empty = document.createElement("p");
    empty.className = "forward-empty";
    empty.textContent = q ? "No chats match." : "No chats yet.";
    list.appendChild(empty);
    return;
  }
  for (const [roomKey, room] of rooms) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "forward-row";
    row.setAttribute("role", "listitem");
    const name = room.name || `${roomKey.slice(0, 8)}...`;
    row.innerHTML = `<img src="${esc(avatar(name, 28, room.avatar))}" alt="" /><span>${esc(name)}</span>`;
    row.addEventListener("click", () => { void forwardSelected(roomKey); });
    list.appendChild(row);
  }
}

async function forwardSelected(targetRoomKey) {
  const fromRoom = S.activeRoom;
  const items = forwardItems(S.messages[fromRoom], selectedMsgIds);
  closeAllModals();
  stopSelecting({ render: false });
  if (!items.length || !S.rooms[targetRoomKey]) return;
  await openRoom(targetRoomKey);
  // A few seconds apart, under the chat's spam limit, so many at once never
  // get the sender kicked.
  const gap = forwardGapMs(S.rooms[targetRoomKey]?.moderation?.spamRateLimit);
  if (items.length > 2) showForwardNote(`Forwarding ${items.length} messages, a moment apart so the chat's spam limit is not reached.`);
  for (const [index, item] of items.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    try {
      if (item.text) {
        const resp = await chat.sendMessage(targetRoomKey, { message: item.text, forwarded: true });
        if (resp.sent) appendMessage(targetRoomKey, resp.sent);
      } else if (!(await screenAndUploadFiles([await forwardedFile(item.file, fromRoom)], { roomKey: targetRoomKey, forwarded: true }))) {
        return;
      }
    } catch (err) {
      // A room's filters apply to what is forwarded into it, as to anything
      // typed there. The rest wait rather than go out of order.
      showModerationToast(err?.message || "That message could not be forwarded.", err || {});
      return;
    }
  }
  playSound("send");
  if (items.length > 2) showForwardNote(`${items.length} messages forwarded.`);
}

// A file to forward, opened with the key it was sealed with, to go out sealed
// again for the chat it goes to.
async function forwardedFile({ url, fileName, fileKey, roomKey }, fromRoom) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`${fileName} could not be opened to forward it.`);
  const blob = await decryptedBlob(resp, fileKey || roomKey || fromRoom, mimeFromName(fileName));
  return new File([blob], fileName, { type: blob.type });
}

$("select-cancel")?.addEventListener("click", () => stopSelecting());
$("select-forward")?.addEventListener("click", () => {
  if (!selectedMsgIds.size) return;
  const search = $("forward-search");
  if (search) search.value = "";
  renderForwardList("");
  openModal("forward-modal");
  search?.focus();
});
$("forward-search")?.addEventListener("input", (e) => renderForwardList(e.target.value || ""));

function showMsgInfo(e, msg) {
  let popup = $("msg-info-popup");
  if (!popup) {
    popup = document.createElement("div");
    popup.id = "msg-info-popup";
    popup.className = "msg-info-popup";
    document.body.appendChild(popup);
  }
  const d = new Date(msg.timestamp);
  const sender = isOwnId(msg.sender) ? "You" : (msg.senderName || msg.sender);
  popup.innerHTML = `<strong>${esc(sender)}</strong><br>Sent: ${d.toLocaleDateString([], { weekday: "long", year: "numeric", month: "long", day: "numeric" })} at ${d.toLocaleTimeString()}`;
  popup.style.top = e.clientY + "px";
  popup.style.left = e.clientX + "px";
  popup.style.display = "block";
  setTimeout(() => { popup.style.display = "none"; }, 4000);
  const dismiss = () => { popup.style.display = "none"; document.removeEventListener("click", dismiss); };
  setTimeout(() => document.addEventListener("click", dismiss), 100);
}

function replyTargetFor(msg) {
  return { id: msg.id, sender: msg.sender, sn: msg.senderName || msg.sender, text: replyDisplayText(msg) };
}

function setReply(msg) {
  if (!S.activeRoom || !msg?.id) return;
  setReplyTarget(S.activeRoom, replyTargetFor(msg));
  $("message-input").focus();
}

// A room's reply, set or cleared (null), and shown when the room is open.
function setReplyTarget(roomKey, target) {
  if (!roomKey) return;
  if (target) replyTargets.set(roomKey, target);
  else replyTargets.delete(roomKey);
  storeReplyId(roomKey, target?.id || "");
  if (roomKey === S.activeRoom) showReplyBar(target);
}

function showReplyBar(target) {
  if (!target) {
    $("reply-bar").style.display = "none";
    return;
  }
  const displayName = isOwnId(target.sender) ? "You" : (target.sn || target.sender);
  $("reply-preview").innerHTML = `<span class="reply-author">${esc(displayName)}</span>${esc(String(target.text || "").slice(0, 100))}`;
  $("reply-bar").style.display = "flex";
}

// After the page was loaded again, a reply comes back from the message's id
// once the chat is there. One no longer in the chat is let go.
function restoreStoredReply(roomKey) {
  if (replyTargets.has(roomKey)) return;
  const id = storedReplyId(roomKey);
  if (!id) return;
  const msg = (S.messages[roomKey] || []).find((m) => m.id === id && m.type !== "system");
  setReplyTarget(roomKey, msg ? replyTargetFor(msg) : null);
}

$("reply-cancel")?.addEventListener("click", () => {
  setReplyTarget(S.activeRoom, null);
  // The button goes with the bar, so the focus goes on to the message box.
  $("message-input")?.focus();
});

function appendSystemMsg(roomKey, text) {
  if (!S.messages[roomKey]) S.messages[roomKey] = [];
  S.messages[roomKey].push({ type: "system", text, id: `sys-${Date.now()}-${Math.random().toString(36).slice(2)}`, timestamp: Date.now() });
  if (roomKey !== S.activeRoom) return;
  // Searching: drawn again where the reader is, not at the newest.
  if (messageSearchQuery.trim()) {
    renderMessages(roomKey, false);
    return;
  }
  const container = $("messages");
  const el = document.createElement("div");
  el.className = "system-msg";
  el.textContent = text;
  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  container.appendChild(el);
  if (atBottom) stickToBottom(container);
}

function formatBlockDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes || hours) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

function buildModerationToastMessage(message, details = {}) {
  const blockedUntil = Number(details.blockedUntil || 0);
  const remainingMs = blockedUntil ? Math.max(0, blockedUntil - Date.now()) : Number(details.remainingMs || 0);
  if (!remainingMs && !blockedUntil) return message;

  const unblockedAt = blockedUntil
    ? new Date(blockedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : "";
  const timing = [`Remaining time: ${formatBlockDuration(remainingMs)}`];
  if (unblockedAt) timing.push(`Unblocked at ${unblockedAt}`);
  return `${message}. ${timing.join(". ")}`;
}

let moderationToastCleanup = null;

function showModerationToast(message, details = {}) {
  // Remove any existing toast
  if (moderationToastCleanup) moderationToastCleanup();
  const toast = document.createElement("div");
  toast.className = "moderation-toast";
  toast.innerHTML = `<span class="moderation-toast-icon">⚠️</span><span class="moderation-toast-text"></span><button type="button" class="moderation-toast-close" aria-label="Dismiss">&times;</button>`;
  const text = toast.querySelector(".moderation-toast-text");
  const render = () => { text.textContent = buildModerationToastMessage(message, details); };
  render();
  const interval = details.blockedUntil ? setInterval(render, 1000) : null;
  const removeToast = () => {
    if (interval) clearInterval(interval);
    if (moderationToastCleanup === removeToast) moderationToastCleanup = null;
    toast.remove();
  };
  moderationToastCleanup = removeToast;
  toast.querySelector(".moderation-toast-close").addEventListener("click", removeToast);
  const panel = $("chat-active") || document.body;
  panel.appendChild(toast);
  // Auto-dismiss after 8 seconds
  setTimeout(() => { if (toast.parentNode) removeToast(); }, 8000);
}

function appendMessage(roomKey, msg) {
  if (!chatMessageRenders(msg)) return false;
  if (!S.messages[roomKey]) S.messages[roomKey] = [];
  if (S.messages[roomKey].some((m) => m.id && m.id === msg.id)) return false;
  S.messages[roomKey].push(msg);

  if (roomKey === S.activeRoom) {
    // Searching: drawn again where the reader is, so a message arriving does
    // not take them away from one the search found.
    if (messageSearchQuery.trim()) {
      renderMessages(roomKey, false);
      return true;
    }
    const container = $("messages");
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    let el;
    if (msg.type === "system") {
      const text = systemText(msg);
      if (!text) return true;
      el = document.createElement("div");
      el.className = "system-msg";
      el.textContent = text;
    } else {
      msg.roomKey = msg.roomKey || roomKey;
      el = makeMsgEl(msg);
      el.classList.add("msg-animate");
      groupWithPrevious(container.lastElementChild, el);
    }
    container.appendChild(el);
    // A message with an image grows after paint; hold the bottom until it settles.
    if (atBottom) stickToBottom(container);
  }
  return true;
}

// When they joined comes only with their join, as the backend kept it. Taking
// the moment their profile landed instead put anyone whose join this device
// never heard at the top of @ as the newest in the room.
function patchRoomsForPeer(peerId, username, bio, peerAvatar, restrictKeys, joinedAt) {
  const fillMember = (room) => {
    if (!room.members) room.members = {};
    const at = Number.isFinite(joinedAt) && joinedAt > 0 ? joinedAt : room.members[peerId]?.joinedAt;
    room.members[peerId] = {
      ...(room.members[peerId] || {}),
      username, bio, avatar: peerAvatar,
      ...(at ? { joinedAt: at } : {}),
    };
  };
  const fillDM = (room) => {
    room.name = isOwnId(peerId) ? "You" : username;
    room.bio = bio || "";
    room.avatar = peerAvatar;
  };
  if (restrictKeys?.length) {
    for (const rk of restrictKeys) {
      const room = S.rooms[rk];
      if (!room) continue;
      fillMember(room);
      if (room.isDM && peerIdEq(room.dmWith, peerId)) fillDM(room);
    }
    return;
  }
  for (const room of Object.values(S.rooms)) {
    if (room.members?.[peerId]) fillMember(room);
    if (room.isDM && peerIdEq(room.dmWith, peerId)) fillDM(room);
  }
}

function refreshActiveChatForPeer(peerId, username, peerAvatar) {
  if (!S.activeRoom) return;
  const activeRoom = S.rooms[S.activeRoom];
  if (activeRoom?.isDM && peerIdEq(activeRoom.dmWith, peerId)) {
    const shown = isOwnId(peerId) ? "You" : username;
    $("chat-room-name").textContent = shown;
    $("chat-room-avatar").src = avatar(shown, 32, peerAvatar);
  }
  const msgs = S.messages[S.activeRoom];
  if (!msgs?.length) return;
  let changed = false;
  for (const m of msgs) {
    // Only a new name. Each connection announces the same one again, and a
    // rebuild for every one of them blinked the pictures in the room.
    if (peerIdEq(m.sender, peerId) && m.senderName !== username) { m.senderName = username; changed = true; }
  }
  if (changed) renderMessages(S.activeRoom, false);
}

async function refreshActiveRoom() {
  try {
    await loadRooms();
    renderRoomList();
    // The chat open when the history was asked for. Read again once it came
    // back, a chat opened in between got the other one's history, which then
    // stayed in it until a reload: a direct message showing P2P Republic.
    const roomKey = S.activeRoom;
    if (roomKey) {
      const room = S.rooms[roomKey];
      if (room) {
        $("chat-room-name").textContent = room.name || roomKey.slice(0, 8) + "...";
        $("chat-room-avatar").src = avatar(room.name, 32, room.avatar);
      }
      const { messages: fresh } = await chat.getHistory(roomKey);
      const _existing = S.messages[roomKey] || [];
      // Counted as the buffer is, as the sync check does: raw history carries
      // reactions that never reach the pane, so a room with one rebuilt itself
      // after every sync with every peer, and its pictures blinked.
      if (fresh && fresh.filter(chatMessageRenders).length > _existing.length) {
        const firstRender = _existing.length === 0;
        S.messages[roomKey] = extractReactions(roomKey, mergeWithHistory(_existing, fresh));
        renderMessages(roomKey, firstRender);
      }
      updateRoomPeerCount(roomKey);
    }
  } catch {}
}

function connectGlobalSSE() {
  if (globalES) globalES.close();
  if (sseHealthTimer) { clearInterval(sseHealthTimer); sseHealthTimer = null; }
  reconnectDelay = 1000;
  lastSseTime = Date.now();

  const es = new EventSource(chat.receiveAllUrl());
  globalES = es;

  const touch = () => { lastSseTime = Date.now(); };

  es.addEventListener("heartbeat", touch);

  es.addEventListener("identity", (ev) => {
    touch();
    try {
      const { id } = JSON.parse(ev.data);
      if (S.profile) S.profile.id = id;
    } catch {}
  });

  es.addEventListener("message", (ev) => {
    touch();
    try {
      const msg = JSON.parse(ev.data);
      const rk = msg.roomKey;
      if (!rk) return;
      if (msg.type === "reaction") {
        processReactionEntry(rk, msg);
        if (rk === S.activeRoom) updateReactionBubblesFor(msg.msgId);
        const room = S.rooms[rk];
        if (room && msg.sender !== S.profile?.id) {
          const reactName = S.peerProfiles[msg.sender]?.username || msg.senderName || msg.sender;
          if (msg.emoji) {
            room.lastMessage = newestLastMessage(room.lastMessage, {
              sender: msg.sender, senderName: reactName,
              message: `reacted ${msg.emoji}`, timestamp: msg.timestamp,
            });
          }
          if (!S.reactionNotified[rk]) S.reactionNotified[rk] = {};
          if (!S.reactionNotified[rk][msg.msgId]) S.reactionNotified[rk][msg.msgId] = new Set();
          const alreadyNotified = S.reactionNotified[rk][msg.msgId].has(msg.sender);
          // Only a reaction to something you wrote is news to you.
          if (!alreadyNotified && msg.emoji && msg.onOwnMessage === true && !readAlready(room, msg)) {
            S.reactionNotified[rk][msg.msgId].add(msg.sender);
            if (rk !== S.activeRoom) {
              room.unreadCount = (room.unreadCount || 0) + 1;
              if (!room.isMuted) playSound("message");
            } else {
              if (!room.isMuted) playSound("pop");
            }
          }
          renderRoomList();
          updateTabTitle();
        } else if (room && msg.sender === S.profile?.id && msg.emoji) {
          room.lastMessage = newestLastMessage(room.lastMessage, {
            sender: msg.sender, senderName: "You",
            message: `reacted ${msg.emoji}`, timestamp: msg.timestamp,
          });
          renderRoomList();
        }
        return;
      }
      if (!appendMessage(rk, msg)) return;

      const room = S.rooms[rk];
      if (!room) return;
      const isSystem = msg.type === "system";
      if (room.isDM && (room.pendingAcceptance || room.rejected) && room.dmWith && msg.sender && !isSystem &&
          peerIdEq(msg.sender, room.dmWith)) {
        room.pendingAcceptance = false;
        room.rejected = false;
        delete S.pendingDMs?.[rk];
        applyDMComposerGate(rk);
      }
      const msgText = typeof msg.message === "string" ? msg.message : "";
      // As the backend keeps it: a file by its name, not its address, and
      // the newest one, so a message that comes late leaves the list as it is.
      if (!isSystem && msgText) room.lastMessage = newestLastMessage(room.lastMessage, lastMessageOf(msg));

      // What you wrote on another of your devices is not news to you, and
      // nor is what was read on one already: history that comes after.
      if (!isSystem && !isOwnId(msg.sender) && !readAlready(room, msg)) {
        if (rk !== S.activeRoom || !chatOnScreen()) {
          room.unreadCount = (room.unreadCount || 0) + 1;
          if (msgText && isMentioned(msgText, rk)) {
            room.unreadMentions = (room.unreadMentions || 0) + 1;
            playSound("mention");
          } else if (!room.isMuted) {
            playSound("message");
          }
        } else {
          if (msgText && isMentioned(msgText, rk) && !room.isMuted) {
            playSound("mention");
          } else if (!room.isMuted) {
            playSound("receive");
          }
        }
      }
      renderRoomList();
      updateTabTitle();
    } catch {}
  });

  // Read on another of this person's devices: as far as it says, and what
  // came after it stays unread. Never more unread than counted here.
  es.addEventListener("room-read", (ev) => {
    touch();
    try {
      const data = JSON.parse(ev.data);
      const room = S.rooms[data.roomKey];
      if (!room) return;
      room.readUpTo = Math.max(Number(room.readUpTo) || 0, Number(data.readUpTo) || 0);
      room.lastReadTs = Math.max(Number(room.lastReadTs) || 0, Number(data.lastReadTs) || 0);
      const count = Math.max(0, Number(data.unreadCount) || 0);
      room.unreadCount = Math.min(room.unreadCount || 0, count);
      room.unreadMentions = Math.min(room.unreadMentions || 0, Math.max(0, Number(data.unreadMentions) || 0), room.unreadCount);
      renderRoomList();
      updateTabTitle();
    } catch {}
  });

  es.addEventListener("peersCount", (ev) => {
    touch();
    try { JSON.parse(ev.data); } catch {}
    updateRoomPeerCount(S.activeRoom);
  });

  es.addEventListener("room-update", (ev) => {
    touch();
    try {
      const data = JSON.parse(ev.data);
      let room = S.rooms[data.roomKey];

      if (!room) {
        S.rooms[data.roomKey] = { roomKey: data.roomKey, members: {} };
        room = S.rooms[data.roomKey];
      }

      // Preserve locally-managed state (unread counts and lastMessage)
      const prevUnread = room.unreadCount;
      const prevMentions = room.unreadMentions;
      const prevLastMessage = room.lastMessage;
      const prevModeration = room.moderation;

      Object.assign(room, data);
      if (!room.pendingAcceptance && S.pendingDMs?.[data.roomKey]) {
        delete S.pendingDMs[data.roomKey];
        renderRequestsButton();
      }

      room.unreadCount = prevUnread;
      room.unreadMentions = prevMentions;
      if (prevLastMessage) room.lastMessage = prevLastMessage;
      // A change of settings comes signed by the creator and shows; an older
      // update without any keeps the ones already here.
      if (!data.moderation && prevModeration) room.moderation = prevModeration;

      renderRoomList();

      if (data.roomKey === S.activeRoom) {
        // Single display name for consistency across all UI elements
        const roomDisplayName = room.name || data.roomKey.slice(0, 8) + "...";

        $("chat-room-name").textContent = roomDisplayName;
        $("chat-room-avatar").src = avatar(roomDisplayName, 32, room.avatar);

        // Live-update the Room Info Modal if it's open
        if ($("room-info-modal")?.classList.contains("open")) {
          $("ri-name").textContent = roomDisplayName;
          $("ri-bio").textContent = room.bio || "No description";
          $("ri-creator").textContent = room.createdByName || room.createdBy || "Unknown";
          $("ri-avatar").src = avatar(roomDisplayName, 64, room.avatar);

          const linkEl = $("ri-link");
          const linkRow = $("ri-link-row");
          if (linkEl && linkRow) {
            if (!room.isDM && room.link && /^https?:\/\//i.test(room.link)) {
              linkEl.href = room.link;
              linkEl.textContent = room.link;
              linkRow.style.display = "";
            } else {
              linkRow.style.display = "none";
            }
          }

          const riModSection = $("ri-moderation");
          const riModSettings = $("ri-mod-settings");
          if (riModSection && riModSettings) {
            if (room.isDM) {
              riModSection.style.display = "none";
            } else {
              riModSection.style.display = "";
              renderModerationInfo(riModSettings, room.moderation);
            }
          }

          refreshRoomInfoMembers?.();
        }

        applyDMComposerGate(data.roomKey);
      }
    } catch {}
  });

  es.addEventListener("online-peers", (ev) => {
    touch();
    try {
      const { peers: ids, idle } = JSON.parse(ev.data);
      takePresenceLists(ids, Array.isArray(idle) ? idle : []);
      loadRooms().then(() => {
        renderRoomList();
        updateRoomPeerCount(S.activeRoom);
      }).catch(() => {});
    } catch {}
  });

  es.addEventListener("peer-status", (ev) => {
    touch();
    try {
      const { peerId, isOnline } = JSON.parse(ev.data);
      if (isOnline) {
        presenceHold.online(peerId);
        S.onlinePeers.add(peerId);
        attachmentWaits.wake();
      } else {
        // Usually a redial. Keep them on screen until the grace runs out, and
        // let the prune below take them off if they really have gone.
        presenceHold.offline(peerId);
        schedulePresencePrune();
        return;
      }
      updateRoomPeerCount(S.activeRoom);
      renderRoomList();
      // The offline note in a direct room hangs off this.
      applyDMComposerGate(S.activeRoom);
      refreshPresence(peerId);
    } catch {}
  });

  es.addEventListener("peer-idle", (ev) => {
    touch();
    try {
      const { peerId, idle } = JSON.parse(ev.data);
      if (idle) S.idlePeers.add(peerId);
      else S.idlePeers.delete(peerId);
      refreshPresence(peerId);
    } catch {}
  });

  es.addEventListener("member-update", (ev) => {
    touch();
    try {
      const data = JSON.parse(ev.data);
      const { peerId, username, bio, isOnline } = data;
      const peerAvatar = data.avatar || null;
      const peerRooms = Array.isArray(data.rooms) ? data.rooms : null;
      if (!username) return;
      // Keeps what the update does not carry, such as the person key that ties
      // someone's devices together.
      S.peerProfiles[peerId] = { ...S.peerProfiles[peerId], username, bio, avatar: peerAvatar, updatedAt: Date.now() };
      if (isOnline) S.onlinePeers.add(peerId);
      patchRoomsForPeer(peerId, username, bio, peerAvatar, peerRooms, data.joinedAt);
      refreshActiveChatForPeer(peerId, username, peerAvatar);
      updateRoomPeerCount(S.activeRoom);
      renderRoomList();
    } catch {}
  });

  es.addEventListener("member-leave", (ev) => {
    touch();
    try {
      const { roomKey, peerId } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (room?.members?.[peerId]) delete room.members[peerId];
      updateRoomPeerCount(roomKey);
      renderRoomList();
    } catch {}
  });

  es.addEventListener("profile-update", (ev) => {
    touch();
    try {
      const { peerId, username, bio, avatar: profileAvatar } = JSON.parse(ev.data);
      const peerAvatar = profileAvatar || null;
      S.peerProfiles[peerId] = { ...S.peerProfiles[peerId], username, bio, avatar: peerAvatar, updatedAt: Date.now() };
      patchRoomsForPeer(peerId, username, bio, peerAvatar, null);
      refreshActiveChatForPeer(peerId, username, peerAvatar);
      updateRoomPeerCount(S.activeRoom);
      renderRoomList();
      // Renamed from another of this person's devices.
      if (peerId === S.profile?.id) {
        chat.getProfile().then((profile) => {
          S.profile = profile;
          renderOwnProfile();
        }).catch(() => {});
      } else if (!isOwnId(peerId)) {
        // It may be another of this person's devices, proven just now.
        chat.getProfile().then((profile) => {
          S.profile = profile;
          if (isOwnId(peerId)) {
            patchRoomsForPeer(peerId, username, bio, peerAvatar, null);
            renderRoomList();
          }
        }).catch(() => {});
      }
    } catch {}
  });

  es.addEventListener("sync-complete", async () => {
    touch();
    await refreshActiveRoom();
  });

  // The room moved to a new key: the list shows the new one, and an open page
  // goes on there.
  es.addEventListener("room-moved", async (ev) => {
    touch();
    try {
      const { from, to } = JSON.parse(ev.data);
      await loadRooms();
      renderRoomList();
      followMovedRooms({ [from]: to });
    } catch {}
  });

  es.addEventListener("dm-invite", (ev) => {
    touch();
    try {
      const { roomKey, fromId, fromUsername, fromAvatar, fromBio } = JSON.parse(ev.data);
      if (S.rooms[roomKey]) return;
      if (!S.pendingDMs) S.pendingDMs = {};
      S.pendingDMs[roomKey] = { fromId, fromUsername, fromAvatar, fromBio };
      // A request used to take the whole screen the moment it arrived, and a
      // second one replaced the first with no way back to it. They wait behind
      // a line of text in the sidebar instead.
      renderRequestsButton();
      if (document.getElementById("requests-modal")?.classList.contains("open")) renderRequestsList();
    } catch {}
  });

  es.addEventListener("dm-accepted", (ev) => {
    touch();
    try {
      const { roomKey, fromId, fromUsername, fromAvatar, fromBio } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (room?.isDM) {
        if (fromUsername) room.name = isOwnId(fromId) ? "You" : fromUsername;
        room.avatar = fromAvatar || null;
        room.bio = fromBio || "";
        room.pendingAcceptance = false;
        room.rejected = false;
        delete S.pendingDMs?.[roomKey];
        renderRoomList();
        if (roomKey === S.activeRoom) {
          $("chat-room-name").textContent = room.name;
          $('chat-room-avatar').src = avatar(room.name, 32, room.avatar);
          applyDMComposerGate(roomKey);
        }
      }
    } catch {}
  });

  // Gone from here without this page leaving it: another of this person's
  // devices left it, or it gave way to the copy the other person offered of
  // the same chat.
  es.addEventListener("room-left", (ev) => {
    touch();
    try {
      const { roomKey } = JSON.parse(ev.data);
      if (!S.rooms[roomKey]) return;
      delete S.rooms[roomKey];
      if (S.activeRoom === roomKey) {
        S.activeRoom = null;
        $("chat-active").style.display = "none";
        $("chat-empty").style.display = "flex";
      }
      renderRoomList();
    } catch {}
  });

  es.addEventListener("dm-left", (ev) => {
    touch();
    try {
      const { roomKey, username } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (!room?.isDM) return;
      room.leftByPeer = true;
      room.leftByName = username || room.name;
      renderRoomList();
      applyDMComposerGate(roomKey);
    } catch {}
  });

  es.addEventListener("dm-back", (ev) => {
    touch();
    try {
      const { roomKey } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (!room?.isDM) return;
      room.leftByPeer = false;
      delete room.leftByName;
      renderRoomList();
      applyDMComposerGate(roomKey);
    } catch {}
  });

  es.addEventListener("dm-blocked", (ev) => {
    touch();
    try {
      const { roomKey } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (!room?.isDM) return;
      room.pendingAcceptance = false;
      room.blockedByPeer = true;
      delete S.pendingDMs?.[roomKey];
      renderRoomList();
      applyDMComposerGate(roomKey);
    } catch {}
  });

  es.addEventListener("dm-rejected", (ev) => {
    touch();
    try {
      const { roomKey, fromUsername } = JSON.parse(ev.data);
      const room = S.rooms[roomKey];
      if (room?.isDM) {
        room.pendingAcceptance = false;
        room.rejected = true;
        renderRoomList();
        applyDMComposerGate(roomKey);
      }
      if (S.settings.notifications) {
        try { new Notification(`${fromUsername || "Peer"} declined your message request`); } catch {}
      }
    } catch {}
  });

  sseHealthTimer = setInterval(() => {
    if (Date.now() - lastSseTime > 20_000) {
      console.warn("[chat] SSE stale, reconnecting...");
      es.close();
      connectGlobalSSE();
    }
  }, 5_000);

  es.onopen = async () => {
    reconnectDelay = 1000;
    lastSseTime = Date.now();
    // The backend lets go of this page's chat when its stream ends, so once
    // the stream is back the page says again which chat is on screen.
    if (S.activeRoom && chatOnScreen()) await chat.setActive(S.activeRoom).catch(() => {});
    refreshActiveRoom();
  };
  es.onerror = () => { es.close(); scheduleReconnect(); };

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectGlobalSSE();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  }
}

// Named on any of your devices: "@ada@mobile" is you on your desktop too.
function isMentioned(message, roomKey) {
  if (!S.profile?.username) return false;
  return mentionsPerson(message, roomMentionNames(roomKey), [S.profile.username, S.profile.displayName]);
}

$('create-room-btn')?.addEventListener('click', () => {
  $("new-room-avatar-preview").src = avatar('?', 64);
  pendingRoomAvatar = null;
  $("new-room-link").value = "";
  openModal('create-room-modal');
  queueMicrotask(() => $("new-room-name")?.focus());
});
$("create-room-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (creatingRoom) return;
  const name = $("new-room-name").value.trim();
  if (!name) { alert("Room name required."); return; }
  const confirmBtn = $("create-room-confirm");
  creatingRoom = true;
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Creating…"; }
  try {
    if (!(await pictures.settled())) return;
    const body = { name, bio: $("new-room-bio").value.trim(), link: $("new-room-link").value.trim() };
    if (pendingRoomAvatar) body.avatar = pendingRoomAvatar;
    body.moderation = {
      ...readRoomChecks("mod-"),
      spamRateLimit: parseInt($("mod-spam-limit")?.value || "10", 10) || 10,
    };
    const { roomKey } = await chat.createRoom(body);
    await chat.joinRoom(roomKey);
    await loadRooms();
    renderRoomList();
    closeAllModals();
    openRoom(roomKey);
    $("new-room-name").value = "";
    $("new-room-bio").value = "";
    $("new-room-link").value = "";
    pendingRoomAvatar = null;
    fillRoomChecks("mod-", {});
    if ($("mod-spam-limit")) $("mod-spam-limit").value = "10";
    saveDrafts().catch(() => {});
  } catch (err) { alert(err.message); }
  finally {
    creatingRoom = false;
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = "Create"; }
  }
});

$('join-room-btn')?.addEventListener('click', () => { openModal('join-room-modal'); queueMicrotask(() => $('join-room-key')?.focus()); });
let joiningRoom = false;
$("join-room-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (joiningRoom) return;
  const pasted = $("join-room-key").value.trim();
  // A room key, or an invite link, which can also say who made the room.
  const bareKey = /^[a-f0-9]{64}$/i.test(pasted);
  const key = bareKey ? pasted.toLowerCase() : parseInvite(pasted);
  if (!key) { alert("Invalid room key or invite link."); return; }
  // Finding the room can take a few seconds, and a button that does nothing
  // in the meantime gets pressed again.
  const confirmBtn = $("join-room-confirm");
  joiningRoom = true;
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Joining…"; }
  try {
    await chat.joinRoom(key, bareKey ? "" : pasted);
    await loadRooms();
    renderRoomList();
    closeAllModals();
    openRoom(key);
    $("join-room-key").value = "";
    refreshRoomHeader(key);
    saveDrafts().catch(() => {});
  } catch (err) { alert(err.message); }
  finally {
    joiningRoom = false;
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = "Join"; }
  }
});

$("message-input")?.addEventListener("focus", initAudio, { once: true });

let _draftTimer = null;
$("message-input")?.addEventListener("input", () => {
  clearTimeout(_draftTimer);
  _draftTimer = setTimeout(() => { if (S.activeRoom) saveDraft(S.activeRoom, $("message-input").value); }, 600);
});

$("message-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("message-input");
  const msg = input.value.trim();
  // The room it was typed in. Switching rooms while it sends must not move it.
  const roomKey = S.activeRoom;
  if (!msg || !roomKey) return;
  const savedMsg = msg;
  input.value = "";
  resizeMessageField();
  saveDraft(roomKey, "");
  const body = { message: msg };
  const reply = replyTargets.get(roomKey) || null;
  if (reply) { body.replyTo = reply; setReplyTarget(roomKey, null); }
  // Not sent: the reply comes back with the words, unless another was picked.
  const keepReply = () => { if (reply && !replyTargets.has(roomKey)) setReplyTarget(roomKey, reply); };
  try {
    const resp = await chat.sendMessage(roomKey, body);
    if (resp.sent) appendMessage(roomKey, resp.sent);
    playSound("send");
  } catch (err) {
    console.error("Send failed:", err);
    // Not sent, so the words come back: in the message box, or as the chat's
    // draft in the list when another chat is open by now.
    saveDraft(roomKey, savedMsg);
    keepReply();
    if (S.activeRoom === roomKey) {
      input.value = savedMsg;
      resizeMessageField();
    } else renderRoomList();
    // Check for moderation block (403)
    if (err?.status === 403 && err?.moderation === true) {
      let toastMsg;
      if (err.action === "warn") {
        toastMsg = "Message blocked - please rephrase.";
      } else if (err.action === "final-warn") {
        toastMsg = "Message blocked again - please rephrase before sending.";
      } else {
        toastMsg = err.message;
      }
      showModerationToast(toastMsg, err);
    } else {
      // Anything else went nowhere, so the reason shows.
      showModerationToast(err?.message ? `Not sent: ${err.message}` : "Not sent. Try again.");
    }
  }
});

// Who @ offers in a room: never you, on this device or another of yours. A
// direct chat is with one person, so it offers their devices only: the one it
// is with, and any that proved they are that person. Its member list could hold
// your own devices and leave the other person out.
function mentionPeople(room) {
  const people = Object.entries(room.members || {}).map(([id, m]) => ({ id, username: m.username || id }));
  if (!room.isDM) return people.filter((m) => !isOwnId(m.id));
  const partner = room.dmWith;
  if (!partner || isOwnId(partner)) return [];
  const person = S.peerProfiles[partner]?.person || "";
  const theirs = people.filter((m) => !isOwnId(m.id) &&
    (peerIdEq(m.id, partner) || (!!person && S.peerProfiles[m.id]?.person === person)));
  if (!theirs.some((m) => peerIdEq(m.id, partner))) {
    theirs.unshift({ id: partner, username: S.peerProfiles[partner]?.username || room.name || partner });
  }
  return theirs;
}

function buildMentionPopup() {
  const input = $("message-input");
  const popup = $("mention-popup");
  const val = input.value;
  const cursor = input.selectionStart;
  const before = val.slice(0, cursor);
  const atIdx = mentionQueryStart(before);

  if (atIdx === -1) {
    popup.classList.remove("open"); mentionIdx = -1; return;
  }

  const query = before.slice(atIdx + 1).toLowerCase();
  const room = S.rooms[S.activeRoom];
  if (!room) { popup.classList.remove("open"); mentionIdx = -1; return; }

  // Any word of a name, so "@Ana" finds "Test Ana"; whole names first, then
  // whoever is here, newest in the room first (lib/mentions.js).
  const startsName = (m) => m.username.toLowerCase().startsWith(query);
  const startsWord = (m) => m.username.toLowerCase().split(/\s+/).some((word) => word.startsWith(query));
  const candidates = orderMentionCandidates(
    mentionPeople(room)
      .filter((m) => startsName(m) || startsWord(m))
      .map((m) => ({ ...m, online: peerPresence(m.id) !== "offline", joinedAt: room.members?.[m.id]?.joinedAt })),
    query
  );

  if (candidates.length === 0) { popup.classList.remove("open"); mentionIdx = -1; return; }

  popup.innerHTML = "";
  popup._candidates = candidates.slice(0, 6);
  mentionIdx = 0;
  for (let i = 0; i < popup._candidates.length; i++) {
    const m = popup._candidates[i];
    const item = document.createElement("div");
    item.className = "mention-item" + (i === 0 ? " active" : "");
    const mentionAvatar = S.peerProfiles[m.id]?.avatar || null;
    item.innerHTML = `<img src="${esc(avatar(m.username, 20, mentionAvatar))}" /><span>${esc(m.username)}</span><span class="online-dot ${peerPresence(m.id)}"></span>`;
    item.addEventListener("mousedown", (e) => {
      e.preventDefault();
      insertMention(m);
    });
    popup.appendChild(item);
  }
  popup.classList.add("open");
}

function insertMention(m) {
  const input = $("message-input");
  const popup = $("mention-popup");
  const val = input.value;
  const cursor = input.selectionStart;
  const before = val.slice(0, cursor);
  const atIdx = mentionQueryStart(before);
  if (atIdx === -1) return;
  const newVal = val.slice(0, atIdx) + "@" + m.username + "  " + val.slice(cursor);
  input.value = newVal;
  input.selectionStart = input.selectionEnd = atIdx + m.username.length + 3;
  popup.classList.remove("open"); mentionIdx = -1;
  input.focus();
  resizeMessageField();
}

$("message-input")?.addEventListener("input", () => {
  buildMentionPopup();
  resizeMessageField();
});

$("message-input")?.addEventListener("keydown", (e) => {
  const popup = $("mention-popup");
  const popupOpen = popup.classList.contains("open") && popup._candidates?.length;

  if (popupOpen) {
    const items = popup.querySelectorAll(".mention-item");
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[mentionIdx]?.classList.remove("active");
      mentionIdx = (mentionIdx + 1) % items.length;
      items[mentionIdx]?.classList.add("active");
      items[mentionIdx]?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      items[mentionIdx]?.classList.remove("active");
      mentionIdx = (mentionIdx - 1 + items.length) % items.length;
      items[mentionIdx]?.classList.add("active");
      items[mentionIdx]?.scrollIntoView({ block: "nearest" });
      return;
    }
    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      e.preventDefault();
      if (mentionIdx >= 0 && mentionIdx < popup._candidates.length) {
        insertMention(popup._candidates[mentionIdx]);
      }
      return;
    }
    if (e.key === "Escape") {
      popup.classList.remove("open"); mentionIdx = -1;
      return;
    }
  }

  if (e.key === "Escape") {
    popup.classList.remove("open"); mentionIdx = -1;
    return;
  }

  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("message-form")?.requestSubmit();
  }
});

$("message-input")?.addEventListener("blur", () => {
  setTimeout(() => { $("mention-popup")?.classList.remove("open"); mentionIdx = -1; }, 150);
});

// The checks a room's creator turns on or off: the switch in the create form
// ("mod-" + id) and in Edit room ("edit-mod-" + id), the setting, and its name.
const ROOM_CHECKS = [
  ["abuse-filter", "abuseFilter", "Abuse filter"],
  ["nsfw-filter", "nsfwFilter", "Profanity &amp; slurs"],
  ["adult-filter", "adultDomainFilter", "Adult links"],
  ["explicit-filter", "explicitMediaFilter", "Explicit pictures"],
  ["graphic-filter", "graphicMediaFilter", "Violent or graphic pictures"],
];

function readRoomChecks(prefix) {
  return Object.fromEntries(ROOM_CHECKS.map(([id, field]) => [field, $(prefix + id)?.checked ?? true]));
}

function fillRoomChecks(prefix, moderation) {
  for (const [id, field] of ROOM_CHECKS) {
    const input = $(prefix + id);
    if (input) input.checked = moderation[field] !== false;
  }
}

function renderModerationInfo(container, moderation) {
  container.innerHTML = "";
  if (!moderation) {
    container.innerHTML = '<span class="mod-setting-item">Default settings</span>';
    return;
  }
  const items = ROOM_CHECKS.map(([, field, label]) =>
    `<span class="mod-setting-item">${label}: <strong>${moderation[field] !== false ? "on" : "off"}</strong></span>`);
  const spamLimit = esc(String(moderation.spamRateLimit || 10));
  items.push(`<span class="mod-setting-item">Spam limit: <strong>${spamLimit}</strong> msgs/10s</span>`);
  container.innerHTML = items.join("");
}

// Room info's people, changed in place. Rebuilt on every change of anyone's
// dot, each picture was loaded again and the list blinked; now a row is made
// once per person and only what changed in it is touched.
function showMemberRows(list, rows, people) {
  const shown = new Set();
  let at = list.firstChild;
  for (const person of people) {
    const key = memberKey({ username: person.name, id: person.id });
    let row = rows.get(key);
    if (!row) {
      row = document.createElement("div");
      row.className = "member-row";
      row.style.cursor = "pointer";
      row.append(document.createElement("img"), document.createElement("span"), document.createElement("span"));
      rows.set(key, row);
    }
    const [picture, name, dot] = row.children;
    const src = avatar(person.name, 22, person.picture);
    if (picture.getAttribute("src") !== src) picture.src = src;
    if (name.textContent !== person.name) name.textContent = person.name;
    if (dot.className !== `online-dot ${person.dot}`) dot.className = `online-dot ${person.dot}`;
    row.onclick = () => { closeAllModals(); showUserInfo(person.id, person.name); };
    let remove = row.querySelector(".member-remove");
    if (person.removable && !remove) {
      remove = document.createElement("button");
      remove.type = "button";
      remove.className = "member-remove";
      remove.textContent = "Remove";
      row.append(remove);
    } else if (!person.removable && remove) {
      remove.remove();
      remove = null;
    }
    if (remove) {
      remove.onclick = (ev) => {
        ev.stopPropagation();
        removeRoomMember(person.id, person.name);
      };
    }
    if (row === at) at = at.nextSibling;
    else list.insertBefore(row, at);
    shown.add(key);
  }
  for (const [key, row] of rows) {
    if (shown.has(key)) continue;
    row.remove();
    rows.delete(key);
  }
}

$("chat-header-main")?.addEventListener("click", () => {
  if (!S.activeRoom) return;
  const room = S.rooms[S.activeRoom];
  if (!room) return;

  // A direct message has no room to describe, only a person. Opening their
  // profile puts Block and Report one click away instead of behind a member
  // list of one.
  if (room.isDM && room.dmWith) {
    const peer = S.peerProfiles[room.dmWith] || {};
    showUserInfo(room.dmWith, peer.username || room.name || room.dmWith);
    return;
  }
  $("ri-avatar").src = avatar(room.name, 64, room.avatar);
  $("ri-name").textContent = room.name;
  $("ri-bio").textContent = room.bio || "No description";
  const linkRow = $("ri-link-row");
  const linkEl = $("ri-link");
  const roomLink = room.link || "";
  const safeLink = /^https?:\/\//i.test(roomLink) ? roomLink : "";
  if (!room.isDM && safeLink) {
    linkEl.href = safeLink;
    linkEl.textContent = safeLink;
    linkRow.style.display = "";
  } else {
    linkRow.style.display = "none";
  }
  $("ri-creator").textContent = room.createdByName || room.createdBy || "Unknown";
  $("ri-date").textContent = formatDate(room.createdAt);

  // Sorted as it opens, then held while it is open (holdMemberOrder), and
  // each person's row kept and changed in place.
  let heldOrder = null;
  const memberRows = new Map();
  $("ri-member-list").replaceChildren();
  const renderMemberList = (searchQuery = "") => {
    // Read the room each time rather than closing over it: a removal somebody
    // else made arrives as a room-update while this modal is open, and that is
    // exactly the moment the list has to redraw.
    const room = S.rooms[S.activeRoom];
    if (!room) return;
    const people = [];
    let memberCount = 0;
    const query = searchQuery.toLowerCase().trim();
    
    if (room.isDM && room.dmWith) {
      const dmId = room.dmWith;
      const dmProfile = S.peerProfiles[dmId] || {};
      const dmName = dmProfile.username || room.name || dmId;
      if (!query || dmName.toLowerCase().includes(query)) {
        people.push({ id: dmId, name: dmName, picture: dmProfile.avatar || room.avatar || null, dot: peerPresence(dmId), removable: false });
      }
      memberCount = 1;
    } else {
      const members = room.members || {};
      const removed = new Set((room.bans || []).map((ban) => ban.id));
      const rows = [];
      for (const [id, m] of Object.entries(members)) {
        // Removed people are not in the room. Without this they came back:
        // the list is rebuilt from what peers relay.
        if (removed.has(id)) continue;
        const self = id === S.profile?.id;
        // Someone who never took a name never took part.
        const memberName = nameForPeer(id);
        if (!self && !memberName) continue;
        const presence = peerPresence(id);
        rows.push({
          id,
          m,
          self,
          online: presence !== "offline",
          idle: presence === "idle",
          username: memberName || id,
        });
      }
      // Here first, then away, then gone.
      const rank = (entry) => (entry.online ? (entry.idle ? 1 : 0) : 2);
      const held = holdMemberOrder(heldOrder, collapseMembers(rows).sort((a, b) => rank(a) - rank(b)));
      heldOrder = held.keys;
      memberCount = held.members.length;
      
      for (const { id, m, online: isOn, idle: isIdle, username: memberName } of held.members) {
        if (!query || memberName.toLowerCase().includes(query)) {
          people.push({
            id,
            name: memberName,
            picture: S.peerProfiles[id]?.avatar || m.avatar || null,
            dot: isOn ? (isIdle ? "idle" : "online") : "offline",
            // Only whoever made the room, and never themselves.
            removable: room.isCreator && id !== S.profile?.id,
          });
        }
      }
    }
    showMemberRows($("ri-member-list"), memberRows, people);
    const countEl = $("ri-member-count");
    if (countEl) countEl.textContent = `(${memberCount})`;
  };
  
  renderMemberList();
  // So a removal that arrives from the creator, or someone going idle, shows
  // under the cursor instead of waiting for the modal to be opened again.
  // Nothing is drawn while it is closed.
  refreshRoomInfoMembers = () => {
    if ($("room-info-modal")?.classList.contains("open")) renderMemberList($("ri-member-search")?.value || "");
  };
  
  const searchInput = $("ri-member-search");
  if (searchInput) {
    searchInput.value = "";
    if (room.isDM) {
      searchInput.style.display = "none";
    } else {
      searchInput.style.display = "";
      searchInput.oninput = (e) => renderMemberList(e.target.value);
    }
  }

  const keyRow = $("ri-copy-key").parentElement;
  if (PRE_JOINED_ROOM_KEY && S.activeRoom === PRE_JOINED_ROOM_KEY) {
    keyRow.style.display = "none";
  } else if (room.isDM) {
    keyRow.style.display = "none";
  } else {
    keyRow.style.display = "";
  }

  const inviteRow = $("ri-copy-invite")?.parentElement;
  if (inviteRow) inviteRow.style.display = keyRow.style.display;
  const inviteBtn = $("ri-copy-invite");
  if (inviteBtn) {
    // The link says who made the room, which only the backend knows, so it is
    // asked for as this opens and the click copies it at once.
    const inviteRoom = S.activeRoom;
    const invite = inviteRow?.style.display === "none"
      ? Promise.resolve("")
      : chat.inviteLink(inviteRoom).then((answer) => answer.link || "").catch(() => buildInviteUrl(inviteRoom));
    inviteBtn.onclick = async () => {
      const link = await invite;
      if (!link) return;
      copyText(link).then(() => {
        inviteBtn.textContent = "Copied!";
        setTimeout(() => { inviteBtn.textContent = "Copy"; }, 1500);
      });
    };
  }

  $("ri-copy-key").onclick = () => {
    copyText(S.activeRoom).then(() => {
      $("ri-copy-key").textContent = "Copied!";
      setTimeout(() => { $("ri-copy-key").textContent = "Copy"; }, 1500);
    });
  };

  const riModSection = $("ri-moderation");
  const riModSettings = $("ri-mod-settings");
  if (riModSection && riModSettings) {
    if (room.isDM) {
      riModSection.style.display = "none";
    } else {
      riModSection.style.display = "";
      renderModerationInfo(riModSettings, room.moderation);
    }
  }

  // Only the person who made the room can change it. See lib/room-details.js.
  const editBtn = $("ri-edit");
  if (editBtn) {
    editBtn.style.display = room.isCreator && !room.isDM && !room.removedByCreator ? "" : "none";
    editBtn.onclick = () => openEditRoom(S.activeRoom);
  }

  openModal("room-info-modal");
});

// The room's details as they are now, to change. undefined keeps the picture.
let editingRoomKey = null;
let pendingEditAvatar;

function openEditRoom(roomKey) {
  const room = S.rooms[roomKey];
  if (!room) return;
  editingRoomKey = roomKey;
  pendingEditAvatar = undefined;
  const moderation = room.moderation || {};
  $("edit-room-name").value = room.name || "";
  $("edit-room-bio").value = room.bio || "";
  $("edit-room-link").value = room.link || "";
  $("edit-room-avatar-preview").src = avatar(room.name || roomKey.slice(0, 8), 64, room.avatar);
  fillRoomChecks("edit-mod-", moderation);
  // P2P Republic keeps its link and picture checks on (p2p.js).
  $("edit-mod-link-picture").hidden = roomKey === PRE_JOINED_ROOM_KEY;
  $("edit-mod-spam-limit").value = String(moderation.spamRateLimit || 10);
  $("room-info-modal")?.classList.remove("open");
  openEditor("edit-room-modal");
  queueMicrotask(() => $("edit-room-name")?.focus());
}

$("edit-room-avatar-input")?.addEventListener("change", (e) => pictures.pick(e.target, (picture) => {
  pendingEditAvatar = picture;
  $("edit-room-avatar-preview").src = picture;
}));

let savingRoom = false;
$("edit-room-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const roomKey = editingRoomKey;
  if (savingRoom || !roomKey) return;
  const name = $("edit-room-name").value.trim();
  if (!name) { alert("Room name required."); return; }
  const confirmBtn = $("edit-room-confirm");
  savingRoom = true;
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Saving…"; }
  try {
    if (!(await pictures.settled())) return;
    const body = {
      name,
      bio: $("edit-room-bio").value.trim(),
      link: $("edit-room-link").value.trim(),
      moderation: {
        ...readRoomChecks("edit-mod-"),
        spamRateLimit: parseInt($("edit-mod-spam-limit").value || "10", 10) || 10,
      },
    };
    if (pendingEditAvatar !== undefined) body.avatar = pendingEditAvatar;
    await chat.updateRoom(roomKey, body);
    await loadRooms();
    renderRoomList();
    closeAllModals();
  } catch (err) { alert(err.message); }
  finally {
    savingRoom = false;
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = "Save"; }
  }
});

let _uiCurrentPeerId = null;
let _uiCurrentPeerName = null;

// A person's name from what this desktop has heard: their profile, or what a
// room remembers them as. An id written in where the name belongs is none.
function nameForPeer(id) {
  if (id === S.profile?.id) return S.profile?.username || "";
  const real = (name) => (typeof name === "string" && name && name !== id ? name : "");
  const fromProfile = real(S.peerProfiles[id]?.username);
  if (fromProfile) return fromProfile;
  for (const room of Object.values(S.rooms)) {
    const name = real(room.members?.[id]?.username);
    if (name) return name;
  }
  return "";
}

function isPeerName(name) {
  if (S.profile?.username === name) return true;
  for (const [id, profile] of Object.entries(S.peerProfiles)) {
    if (profile?.username === name && id !== name) return true;
  }
  for (const room of Object.values(S.rooms)) {
    for (const [id, member] of Object.entries(room.members || {})) {
      if (member?.username === name && id !== name) return true;
    }
  }
  return false;
}

// A system line as it reads now: a join or leave written with an id gets the
// name, or nothing when there is none to give.
function systemText(m) {
  return nameNotice(m.text, nameForPeer, isPeerName);
}

// Online, away or gone, for one person's dot. You are always here to yourself.
function peerPresence(id) {
  if (id === S.profile?.id) return "online";
  if (!S.onlinePeers.has(id)) return "offline";
  return S.idlePeers.has(id) ? "idle" : "online";
}

// The other person in a direct chat, on whichever of their devices is here:
// the one the chat is with, or another that proved it is them.
function dmPresence(room) {
  let presence = peerPresence(room.dmWith);
  if (presence !== "online" && room.dmPerson) {
    for (const id of S.onlinePeers) {
      if (S.peerProfiles[id]?.person !== room.dmPerson || isOwnId(id)) continue;
      presence = peerPresence(id);
      if (presence === "online") break;
    }
  }
  return presence;
}

const PRESENCE_LABELS = { online: "Online", idle: "Idle", offline: "Offline" };

function renderUserStatus(peerId) {
  const presence = peerPresence(peerId);
  $("ui-status").innerHTML = `<span class="online-dot ${presence}"></span> ${PRESENCE_LABELS[presence]}`;
}

// Whatever on screen shows this person's dot. A group's count stays a count
// of who is online, away or not.
function refreshPresence(peerId) {
  updateRoomPeerCount(S.activeRoom);
  refreshRoomInfoMembers?.();
  if (_uiCurrentPeerId === peerId) renderUserStatus(peerId);
  if ($("discover-search")?.value) renderDiscoverList();
}

// A person's profile: picture, name, bio and whether they are here. From a
// room it also says when they joined it. Your own shows what you saved, as
// everyone else sees it, with Edit profile in place of Message.
function showUserInfo(senderId, displayName, { roomKey = S.activeRoom } = {}) {
  const isSelf = !!senderId && senderId === S.profile?.id;
  const peer = S.peerProfiles[senderId];
  const name = isSelf
    ? (S.profile.displayName || S.profile.username)
    : (peer?.username || displayName || senderId);
  _uiCurrentPeerId = senderId;
  _uiCurrentPeerName = name;

  $("ui-avatar").src = isSelf
    ? avatar(S.profile.username, 64, S.profile.avatar)
    : avatar(name, 64, peer?.avatar || null);
  $("ui-name").textContent = name;
  $("ui-bio").textContent = (isSelf ? S.profile.bio : peer?.bio) || "";

  renderUserStatus(senderId);

  const room = roomKey ? S.rooms[roomKey] : null;
  const member = room?.members?.[senderId];
  $("ui-joined").textContent = member?.joinedAt ? `Joined ${formatDate(member.joinedAt)}` : "";

  const blocked = isPeerBlocked(senderId);

  const editBtn = $("ui-edit-btn");
  if (editBtn) editBtn.style.display = isSelf ? "" : "none";

  const msgBtn = $("ui-message-btn");
  if (msgBtn) {
    msgBtn.style.display = isSelf ? "none" : "";
    // Offline is fine: the invite is re-sent by shareDMInvites the moment they
    // reconnect, so the room opens now and the note in it explains the wait.
    msgBtn.disabled = blocked;
    msgBtn.textContent = blocked ? "Blocked" : "Message";
  }

  const safety = document.querySelector(".user-info-safety");
  if (safety) safety.style.display = isSelf ? "none" : "";
  const blockBtn = $("ui-block-btn");
  if (blockBtn) {
    blockBtn.textContent = blocked ? "Unblock" : "Block direct messages";
    blockBtn.title = blocked
      ? "Lets this person send you direct messages again"
      : "Stops direct messages from this person. They can still see you in shared rooms.";
  }

  openModal("user-info-modal");
}

function isPeerBlocked(peerId) {
  const id = String(peerId || "").toLowerCase();
  return !!id && S.blockedPeers.some((entry) => entry.peerId === id);
}

async function blockPeer(peerId, username) {
  try {
    const result = await chat.blockPeer({ peerId, username });
    S.blockedPeers = result.blockedPeers || [];
    S.pendingDMs = result.pendingDMs || {};
    closeAllModals();
    renderRoomList();
    applyDMComposerGate(S.activeRoom);
  } catch (err) {
    alert(err.message);
  }
}

async function unblockPeer(peerId) {
  try {
    const result = await chat.unblockPeer({ peerId });
    S.blockedPeers = result.blockedPeers || [];
    renderBlockedList();
    applyDMComposerGate(S.activeRoom);
  } catch (err) {
    alert(err.message);
  }
}

// Nobody runs PeerChat, so a report goes to the maintainers by email. The
// room is named by a hash of its key, never the key itself, which would let
// whoever reads the email into the room and all of its history.
async function reportPeer(peerId, username) {
  const roomKey = S.activeRoom;
  const room = S.rooms[roomKey];
  let roomId = "unknown";
  if (roomKey) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(roomKey));
    roomId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
  }
  const subject = `PeerChat report: ${username || peerId}`;
  const body = [
    `Reported user: ${username || peerId}`,
    `Peer ID: ${peerId}`,
    `Room: ${room?.name || "unknown"}`,
    `Room ID: ${roomId}`,
    `Reported at: ${new Date().toISOString()}`,
    "",
    "What happened?",
    "",
    "",
    "Please describe the behaviour above. PeerChat is peer to peer, so nobody",
    "can remove content for you, but blocking stops their direct messages.",
  ].join("\n");
  closeAllModals();
  window.open(`mailto:${REPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`);
}

function renderBlockedList() {
  const field = $("set-blocked-field");
  const list = $("set-blocked-list");
  if (!field || !list) return;
  list.innerHTML = "";
  if (!S.blockedPeers.length) {
    field.style.display = "none";
    return;
  }
  field.style.display = "";
  for (const entry of S.blockedPeers) {
    const row = document.createElement("div");
    row.className = "blocked-row";
    row.innerHTML = `<span>${esc(entry.username || entry.peerId)}</span>`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-secondary btn-sm";
    btn.textContent = "Unblock";
    btn.addEventListener("click", () => unblockPeer(entry.peerId));
    row.appendChild(btn);
    list.appendChild(row);
  }
}

// One conversation per person, found by who it is with. The key used to be
// sha256 of the two peer ids, and those are public, so anybody who knew both
// could derive it and read the conversation. The backend mints a random one
// now and hands it over on the connection.
function directRoomWith(peerId, peerKey = "") {
  return Object.values(S.rooms).find((room) => isDirectRoomFor(room, peerKey || peerId)) || null;
}

// Your chat with yourself, when the device you are messaging is in it. Your
// devices all join it, so messaging any of them opens it rather than starting
// another one. One it is not in, such as a chat with a reinstalled phone's old
// key, would never reach it.
function chatWithYourself(peerId) {
  return Object.values(S.rooms).find((room) => room.isDM && room.dmWith && isOwnId(room.dmWith) &&
    !room.pendingAcceptance && Object.keys(room.members || {}).some((id) => peerIdEq(id, peerId))) || null;
}

// Your chat with this person, when this is another of their devices: it is in
// that chat, under their name.
function chatWithPersonOf(peerId, peerName) {
  if (isOwnId(peerId)) return null;
  const chats = Object.values(S.rooms)
    .filter((room) => room.isDM && room.dmWith && !room.pendingAcceptance && !room.rejected && !room.blockedByPeer && !isOwnId(room.dmWith))
    .map((room) => ({
      room,
      dmWith: room.dmWith,
      partnerName: room.members?.[room.dmWith]?.username || S.peerProfiles[room.dmWith]?.username || room.name,
      members: Object.keys(room.members || {}),
    }));
  return chatWithPerson(chats, peerId, peerName)?.room || null;
}

// Your chat with the person this device proved it is, on any of their
// devices. The device is asked into it (join-dm) rather than sent a request.
function chatWithProvedPerson(peerId, peerKey = "") {
  const profile = S.peerProfiles[peerId];
  const person = profile?.person;
  if (!person || isOwnId(peerId) || (peerKey && profile.fullKey !== peerKey)) return null;
  return Object.values(S.rooms).find((room) => room.isDM && room.dmPerson === person &&
    !room.pendingAcceptance && !room.rejected && !room.blockedByPeer && !room.leftByPeer) || null;
}

// peerKey is the whole key a link names. The request then goes to that key
// alone; a member picked from a list has only the peer id to go by.
async function openDM(peerId, peerUsername, peerKey = "") {
  const myId = S.profile?.id;
  if (!myId || !peerId || peerId === myId) return;
  try {
    // A link names one device. Picked from a list, it may be another device of
    // someone you already talk to.
    const direct = directRoomWith(peerId, peerKey);
    const proved = direct ? null : chatWithProvedPerson(peerId, peerKey);
    const existing = direct || proved ||
      (peerKey ? null : isOwnId(peerId) ? chatWithYourself(peerId) : chatWithPersonOf(peerId, peerUsername));
    closeAllModals();
    if (existing && !existing.blockedByPeer && !existing.rejected) {
      await openRoom(existing.roomKey);
      if (proved) {
        chat.joinDM({ toId: peerId, toKey: peerKey, toUsername: peerUsername })
          .catch((err) => console.error("[chat] DM error:", err));
      }
      return;
    }
    // A room they blocked or declined goes back through join-dm, which clears
    // the flag and re-sends the request. Otherwise their unblock would never
    // reach us, and a declined request could never be asked again.
    if (existing?.blockedByPeer || existing?.rejected) {
      await chat.joinDM({ toId: peerId, toKey: peerKey, toUsername: peerUsername });
      await loadRooms();
      renderRoomList();
      await openRoom(existing.roomKey);
      return;
    }
    const peer = S.peerProfiles[peerId];
    const peerAv = peer?.avatar || null;
    $("chat-empty").style.display = "none";
    $("chat-active").style.display = "flex";
    $("chat-room-avatar").src = avatar(peerUsername, 32, peerAv);
    $("chat-room-name").textContent = peerUsername || peerId;
    $("chat-room-peers").textContent = "Sending request…";
    $("messages").innerHTML = `<div class="dm-loading-state"><span class="muted small">Sending message request to ${esc(peerUsername || peerId)}…</span></div>`;
    $("message-input").disabled = true;
    $("send-btn").disabled = true;
    const result = await chat.joinDM({
      toId: peerId, toKey: peerKey, toUsername: peerUsername,
      toAvatar: peerAv, toBio: peer?.bio || "",
    });
    if (result.roomKey) {
      delete S.pendingDMs?.[result.roomKey];
      await loadRooms();
      renderRoomList();
      await openRoom(result.roomKey);
    }
  } catch (err) {
    console.error("[chat] DM error:", err);
    $("chat-empty").style.display = "";
    $("chat-active").style.display = "none";
    alert("Could not open DM: " + err.message);
  }
}

/**
 * Removing somebody from a room you made.
 *
 * Permanent, and it is the room's decision rather than a private one, which is
 * why it asks first. Blocking is the private version and stays separate.
 */
async function removeRoomMember(peerId, memberName) {
  const roomKey = S.activeRoom;
  if (!roomKey) return;
  // Every room but P2P Republic, whose key ships with the app, moves to a new
  // key when somebody is removed. See lib/room-move.js.
  const movesKey = roomKey !== PRE_JOINED_ROOM_KEY;
  const confirmed = confirm(
    `Remove ${memberName} from this room?\n\n` +
    "They will not be able to come back, and their other devices go with them. Everyone running PeerChat will stop passing their messages on." +
    (movesKey
      ? " The room also moves to a new key for the people still in it, so invites from before stop working."
      : ""),
  );
  if (!confirmed) return;

  try {
    await chat.removeRoomMember({ roomKey, peerId });
    closeAllModals();
    // Not just the room list: the removal writes a line into the room, and
    // waiting for the next sync tick to notice it meant nothing appeared to
    // have happened.
    await refreshActiveRoom();
  } catch (err) {
    alert("Could not remove them: " + err.message);
  }
}

// Answering one request is not finishing with the window. Closing it meant
// reopening it for the next person waiting; the new conversation is in the chat
// list to open whenever they are done here. With nobody else waiting, the
// conversation opens. Joining it takes a few seconds, and the request shows it
// is on its way until then rather than looking as if nothing happened.
const acceptingDMs = new Set();

async function acceptDM(roomKey) {
  if (acceptingDMs.has(roomKey)) return;
  acceptingDMs.add(roomKey);
  renderRequestsList();
  // The chat it shows in, which may be one already open with the same person.
  let shown = roomKey;
  try {
    const result = await chat.acceptDM({ roomKey });
    if (result.roomKey) {
      shown = result.roomKey;
      delete S.pendingDMs?.[roomKey];
      await loadRooms();
      renderRoomList();
      if (!Object.keys(S.pendingDMs || {}).length && S.rooms[shown]) await openRoom(shown);
    }
  } catch (err) {
    alert("Error: " + err.message);
  } finally {
    acceptingDMs.delete(roomKey);
  }
  renderRequestsButton();
  renderRequestsList();
  if (!Object.keys(S.pendingDMs || {}).length && S.rooms[shown]) $("requests-modal")?.classList.remove("open");
}

async function rejectDM(roomKey) {
  try {
    await chat.rejectDM({ roomKey });
    delete S.pendingDMs?.[roomKey];
    renderRequestsButton();
    renderRequestsList();
  } catch (err) {
    alert("Error: " + err.message);
  }
}

$("ui-message-btn")?.addEventListener("click", () => {
  if (_uiCurrentPeerId) openDM(_uiCurrentPeerId, _uiCurrentPeerName);
});

$("ui-edit-btn")?.addEventListener("click", () => {
  closeAllModals();
  openSettings();
});

$("ui-block-btn")?.addEventListener("click", () => {
  if (!_uiCurrentPeerId) return;
  if (isPeerBlocked(_uiCurrentPeerId)) {
    unblockPeer(_uiCurrentPeerId);
    closeAllModals();
    return;
  }
  blockPeer(_uiCurrentPeerId, _uiCurrentPeerName);
});

$("ui-report-btn")?.addEventListener("click", () => {
  if (_uiCurrentPeerId) reportPeer(_uiCurrentPeerId, _uiCurrentPeerName);
});

/**
 * The people waiting to message you.
 *
 * A request used to open a modal over everything the moment it landed, and a
 * second one replaced the first with no way back to it. They queue behind a
 * line in the sidebar now, and the list is where you answer them.
 */
function renderRequestsButton() {
  const button = $("requests-btn");
  if (!button) return;
  const count = Object.keys(S.pendingDMs || {}).length;
  button.hidden = count === 0;
  button.textContent = `Requests (${count})`;
}

function renderRequestsList() {
  const list = $("requests-list");
  if (!list) return;
  list.innerHTML = "";

  const entries = Object.entries(S.pendingDMs || {});
  if (entries.length === 0) {
    list.innerHTML = '<p class="muted small">Nobody is waiting.</p>';
    return;
  }

  for (const [roomKey, invite] of entries) {
    const name = invite.fromUsername || invite.fromId;
    const row = document.createElement("div");
    row.className = "request-row";
    // Name above, answers below. On one row a long name squeezed the three
    // buttons until the words wrapped a letter at a time.
    const who = document.createElement("div");
    who.className = "request-who";
    who.innerHTML =
      `<img src="${esc(avatar(name, 32, invite.fromAvatar))}" />` +
      `<div class="request-copy"><span>${esc(name)}</span>` +
      `<span class="muted small">wants to message you</span></div>`;

    // Declining answers this one request, so somebody determined asks again.
    // Blocking drops it and stops the next one.
    const block = document.createElement("button");
    block.type = "button";
    block.className = "request-block";
    block.textContent = "Block";
    block.addEventListener("click", () => blockRequest(roomKey, invite));

    const decline = document.createElement("button");
    decline.type = "button";
    decline.className = "btn-secondary";
    decline.textContent = "Decline";
    decline.addEventListener("click", () => rejectDM(roomKey));

    const accept = document.createElement("button");
    accept.type = "button";
    accept.textContent = "Accept";
    accept.addEventListener("click", () => acceptDM(roomKey));

    // Accepted and on its way: a spinner until the conversation is there.
    if (acceptingDMs.has(roomKey)) {
      accept.innerHTML = '<span class="spinner" aria-hidden="true"></span>Opening…';
      accept.setAttribute("aria-busy", "true");
      for (const button of [block, decline, accept]) button.disabled = true;
    }

    const actions = document.createElement("div");
    actions.className = "request-actions";
    actions.append(block, decline, accept);
    row.append(who, actions);
    list.appendChild(row);
  }
}

async function blockRequest(roomKey, invite) {
  const name = invite.fromUsername || invite.fromId;
  if (!confirm(`Block ${name}?\n\nTheir request goes away and they cannot send another. You can unblock them in Settings.`)) return;
  try {
    const result = await chat.blockPeer({ peerId: invite.fromId, username: name });
    S.blockedPeers = result.blockedPeers || [];
    S.pendingDMs = result.pendingDMs || {};
    delete S.pendingDMs[roomKey];
    renderRequestsButton();
    renderRequestsList();
  } catch (err) {
    alert("Could not block them: " + err.message);
  }
}

/**
 * Finding somebody to message.
 *
 * Two halves. Your own code, which anyone can scan to ask you for a direct
 * message, and a search over the welcome room's member list, which is the only
 * place everyone is and so the nearest thing PeerChat has to a directory. No
 * list is kept anywhere for this.
 */
function renderDiscoverQr() {
  const holder = $("discover-qr");
  if (!holder) return;
  holder.innerHTML = "";

  const url = buildDirectInviteUrl(S.profile?.key || "");
  if (!url) {
    holder.innerHTML = '<p class="muted small">Set a display name first and your code appears here.</p>';
    return;
  }

  let matrix;
  try {
    matrix = createQrMatrix(url, "M");
  } catch {
    holder.innerHTML = '<p class="muted small">Could not draw your code.</p>';
    return;
  }

  // A grid of divs rather than a canvas: it scales with the modal and needs no
  // pixel maths to stay sharp.
  const grid = document.createElement("div");
  grid.className = "qr-grid";
  grid.style.gridTemplateColumns = `repeat(${matrix.length}, 1fr)`;
  for (const row of matrix) {
    for (const on of row) {
      const cell = document.createElement("span");
      if (on) cell.className = "qr-on";
      grid.appendChild(cell);
    }
  }
  holder.appendChild(grid);
}

function discoverDirectory(query = "") {
  const room = S.rooms[PRE_JOINED_ROOM_KEY];
  return buildDirectory({
    members: room?.members,
    peerProfiles: S.peerProfiles,
    onlinePeers: S.onlinePeers,
    idlePeers: S.idlePeers,
    bans: room?.bans,
    selfId: S.profile?.id,
    query,
  });
}

function renderDiscoverList() {
  const list = $("discover-list");
  if (!list) return;
  list.innerHTML = "";

  // Nobody is listed until a name is typed: finding one person needs no list
  // of everyone in the public room.
  const query = ($("discover-search")?.value || "").trim();
  if (!query) return;
  const found = discoverDirectory(query);
  if (found.length === 0) {
    list.innerHTML = '<p class="muted small">Nobody by that name.</p>';
    return;
  }

  for (const member of found) {
    const row = document.createElement("div");
    row.className = "member-row";
    row.innerHTML =
      `<img src="${esc(avatar(member.username, 22, member.avatar))}" />` +
      `<span>${esc(member.username)}</span>` +
      `<span class="online-dot ${member.online ? (member.idle ? "idle" : "online") : "offline"}"></span>`;
    row.style.cursor = "pointer";
    row.addEventListener("click", () => {
      closeAllModals();
      openDM(member.id, member.username);
    });
    list.appendChild(row);
  }
}

$("discover-btn")?.addEventListener("click", () => {
  const search = $("discover-search");
  if (search) search.value = "";
  renderDiscoverQr();
  renderDiscoverList();
  openModal("discover-modal");
});

$("discover-search")?.addEventListener("input", () => renderDiscoverList());
$("discover-close")?.addEventListener("click", () => closeAllModals());

$("requests-btn")?.addEventListener("click", () => {
  renderRequestsList();
  openModal("requests-modal");
});

$("requests-close")?.addEventListener("click", () => closeAllModals());


function openSettings() {
  $("set-username").value = S.profile?.username || "";
  // The label is fixed to this device. The name is shared with the person's
  // other devices and can be changed on any of them.
  const device = S.profile?.device || "";
  $("set-username-device").textContent = device ? `@${device}` : "";
  $("set-username-device").hidden = !device;
  $("set-bio").value = S.profile?.bio || "";
  $("set-sounds").checked = S.settings.sounds;
  $("set-notifications").checked = S.settings.notifications;
  $("set-linkpreview").checked = S.settings.linkPreview;
  $("set-avatar-preview").src = avatar(S.profile?.username, 64, S.profile?.avatar);
  pendingAvatar = null;
  renderBlockedList();
  openEditor("settings-modal");
}
$("settings-btn")?.addEventListener("click", openSettings);

$("settings-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = validateUsernameOrAlert($("set-username").value);
  if (!username || !(await pictures.settled())) return;
  const oldUsername = S.profile?.username;
  const lower = username.toLowerCase();
  if (oldUsername?.toLowerCase() !== lower) {
    try { await loadRooms(); } catch (_) {}
    cleanupStaleSelfEntries();
    const isSelfStale = (id) => id !== S.profile?.id && !S.onlinePeers.has(id) &&
      (S.peerProfiles[id]?.username || "").toLowerCase() === oldUsername?.toLowerCase();
    const profileTaken = Object.entries(S.peerProfiles).some(([id, p]) =>
      id !== S.profile?.id && !isSelfStale(id) && p.username?.toLowerCase() === lower
    );
    // Every room, not just the welcome room. A name you share with someone in
    // any room you are in reads as a different person in that room's history.
    const memberTaken = Object.values(S.rooms).some((room) =>
      Object.entries(room.members || {}).some(([id, m]) =>
        id !== S.profile?.id && !isSelfStale(id) && m.username?.toLowerCase() === lower
      )
    );
    if (profileTaken || memberTaken) {
      alert("Username is already taken. Please choose a different one.");
      return;
    }
  }
  try {
    const sounds = $("set-sounds").checked;
    const notifications = $("set-notifications").checked;
    const linkPreview = $("set-linkpreview").checked;
    const body = { username, bio: $("set-bio").value.trim(), notifications, linkPreview, sounds };
    if (pendingAvatar) body.avatar = pendingAvatar;
    const { profile } = await chat.saveProfile(body);
    S.profile = profile;
    S.settings.sounds = sounds;
    S.settings.notifications = notifications;
    S.settings.linkPreview = linkPreview;
    if (oldUsername && oldUsername.toLowerCase() !== username.toLowerCase()) {
      for (const room of Object.values(S.rooms)) {
        if (!room.members) continue;
        for (const [id, m] of Object.entries(room.members)) {
          if (id === S.profile.id) {
            m.username = username;
          } else if (m.username?.toLowerCase() === oldUsername.toLowerCase() && !S.onlinePeers.has(id)) {
            delete room.members[id];
          }
        }
      }
    }
    cleanupStaleSelfEntries();
    renderOwnProfile();
    pendingAvatar = null;
    closeAllModals();
  } catch (err) { alert(err.message); }
});

function showCtxMenu(e, roomKey) {
  ctxTarget = roomKey;
  const menu = $("room-menu");
  const room = S.rooms[roomKey];
  menu.querySelector('[data-action="pin"]').textContent = room?.isPinned ? "Unpin" : "Pin";
  menu.querySelector('[data-action="mute"]').textContent = room?.isMuted ? "Unmute" : "Mute";
  // A direct chat has no key to rejoin with, so it is a chat you leave.
  const leaveBtn = menu.querySelector('[data-action="delete"]');
  if (leaveBtn) leaveBtn.textContent = room?.isDM ? "Leave Chat" : "Leave Room";
  const copyBtn = menu.querySelector('[data-action="copy"]');
  if (copyBtn) {
    const isDM = room?.isDM;
    const isPreJoined = PRE_JOINED_ROOM_KEY && roomKey === PRE_JOINED_ROOM_KEY;
    copyBtn.style.display = (isDM || isPreJoined) ? "none" : "";
  }
  openMenuAt(menu, e.clientX, e.clientY);
}

// Opens a menu at the pointer, above or to the left of it where it would run
// past the window, so the chats at the bottom of the list show every option.
function openMenuAt(menu, x, y) {
  menu.classList.add("open");
  const { width, height } = menu.getBoundingClientRect();
  const { left, top } = menuPosition({
    x, y, width, height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  });
  menu.style.left = left + "px";
  menu.style.top = top + "px";
}

document.addEventListener("click", () => {
  $("room-menu")?.classList.remove("open");
  $("msg-menu")?.classList.remove("open");
});

$("room-menu")?.addEventListener("click", async (e) => {
  const action = e.target.dataset.action;
  if (!action || !ctxTarget) return;
  const room = S.rooms[ctxTarget];
  if (!room) return;

  if (action === "pin") {
    const newPinState = !room.isPinned;
    room.isPinned = newPinState;
    renderRoomList();
    await chat.updateRoom(ctxTarget, { isPinned: newPinState });
  } else if (action === "mute") {
    const newMuteState = !room.isMuted;
    room.isMuted = newMuteState;
    renderRoomList();
    await chat.updateRoom(ctxTarget, { isMuted: newMuteState });
  } else if (action === "copy") {
    copyText(ctxTarget);
  } else if (action === "delete") {
    const question = room.isDM
      ? `Leave your chat with ${room.name || "this person"}? They are told you left.`
      : "Leave this room? You can rejoin with the room key.";
    if (!confirm(question)) return;
    await chat.deleteRoom(ctxTarget);
    delete S.rooms[ctxTarget];
    if (S.activeRoom === ctxTarget) {
      S.activeRoom = null;
      $("chat-active").style.display = "none";
      $("chat-empty").style.display = "flex";
    }
    renderRoomList();
  }

  $("room-menu").classList.remove("open");
  ctxTarget = null;
});

function $(id) { return document.getElementById(id); }

function openModal(id) { $(id)?.classList.add("open"); }
function closeAllModals() {
  pictures.drop();
  document.querySelectorAll(".modal.open").forEach((m) => m.classList.remove("open"));
}

const pictures = createPicturePick({
  prepare: async (file) => {
    await refuseUnsafePicture(file);
    return resizeImage(file);
  },
  refused: (err) => alert(err.message),
});

// Settings and Edit Room ask before they close with something not saved: a
// click beside them, Cancel or Escape lost a new picture without a word.
const EDITORS = [
  { modal: "settings-modal", form: "settings-form", picture: () => pendingAvatar },
  { modal: "edit-room-modal", form: "edit-room-form", picture: () => pendingEditAvatar },
];
let editorOpenedWith = "";

function openEditor(id) {
  editorOpenedWith = formState($(EDITORS.find(({ modal }) => modal === id).form));
  openModal(id);
}

// The open editor's form, when something in it is not saved.
function unsavedForm() {
  const editor = EDITORS.find(({ modal }) => $(modal)?.classList.contains("open"));
  if (!editor) return null;
  const form = $(editor.form);
  return pictures.busy() || editor.picture() || formState(form) !== editorOpenedWith ? form : null;
}

// A click beside a window, its Cancel, or Escape. From the question itself,
// back to the editor.
function dismissModals() {
  const question = $("unsaved-modal");
  if (question?.classList.contains("open")) {
    question.classList.remove("open");
  } else if (unsavedForm()) {
    openModal("unsaved-modal");
    $("unsaved-save")?.focus();
  } else {
    closeAllModals();
  }
}

$("unsaved-discard")?.addEventListener("click", () => closeAllModals());
$("unsaved-save")?.addEventListener("click", () => {
  $("unsaved-modal").classList.remove("open");
  unsavedForm()?.requestSubmit();
});

// A search inside a chat stays open until its button or Escape closes it, or
// another chat opens. Closing it on any click outside it lost the place: the
// chat went back to its newest message as soon as a message it found was
// picked to forward, reacted to or opened.
document.addEventListener("click", (e) => {
  if (e.target.classList.contains("modal") || e.target.hasAttribute("data-close")) dismissModals();
  const ep = $("emoji-panel");
  if (ep?.classList.contains("open") && !e.target.closest("#emoji-panel") && !e.target.closest("#emoji-btn")) {
    closeEmojiPanel();
  }
});

$("room-search")?.addEventListener("input", () => scheduleHomeSearch());

$("chat-search-btn")?.addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  toggleMessageSearchPanel();
});

$("message-search")?.addEventListener("input", () => {
  messageSearchQuery = $("message-search")?.value || "";
  if (S.activeRoom) renderMessages(S.activeRoom);
});

// Escape closes what is on top first: a message's picker or menu, the picture
// viewer, then a window, then picking, the search in the chat and the emoji
// panel. In the chat list's search box it clears the search.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    // A message's reaction picker or menu closes first, and the focus goes
    // back to the message it was opened from.
    const msgMenu = $("msg-menu");
    if (_activeReactPicker || msgMenu?.classList.contains("open")) {
      closeReactPicker();
      msgMenu?.classList.remove("open");
      focusBackToMsg();
      e.preventDefault();
      return;
    }
    const mv = $("media-viewer");
    if (mv?.classList.contains("open")) {
      mv.classList.remove("open");
      $("media-viewer-body").innerHTML = "";
      e.preventDefault();
      return;
    }
    if (document.querySelector(".modal.open")) {
      dismissModals();
      e.preventDefault();
      return;
    }
    const roomSearch = $("room-search");
    if (document.activeElement === roomSearch && roomSearch.value) {
      roomSearch.value = "";
      scheduleHomeSearch();
      e.preventDefault();
      return;
    }
    if ($("app")?.classList.contains("chats-open")) {
      showChats(false);
      e.preventDefault();
      return;
    }
    if (selectMode) {
      stopSelecting();
      e.preventDefault();
      return;
    }
    const msp = $("chat-message-search-panel");
    if (msp && !msp.hidden) {
      closeMessageSearchPanel();
      e.preventDefault();
      return;
    }
    if ($("emoji-panel")?.classList.contains("open")) {
      closeEmojiPanel();
      e.preventDefault();
    }
  }
});

document.addEventListener("click", (ev) => {
  const dlBtn = ev.target.closest(".msg-file-attach-dl-btn");
  if (dlBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    const url = dlBtn.getAttribute("data-file-url");
    const fname = dlBtn.getAttribute("data-file-name");
    if (url) downloadHyperFile(url, fname, dlBtn.getAttribute("data-file-enc") === "1" ? roomRefs.key(dlBtn.getAttribute("data-file-room")) : null);
    return;
  }
  const openZone = ev.target.closest(".msg-file-attach-open");
  if (openZone) {
    ev.preventDefault();
    ev.stopPropagation();
    openFileAttachment(openZone.closest(".msg-file-attach"));
    return;
  }
  const a = ev.target.closest("a[href]");
  if (!a) return;
  const hrefAttr = a.getAttribute("href") || "";
  const hrefLower = hrefAttr.toLowerCase();
  if (a.hasAttribute("download") || hrefLower.startsWith("blob:") || hrefLower.startsWith("data:")) return;
  ev.preventDefault();
  window.open(a.href);
});

// On a narrow window the chats step aside for the conversation (styles.css),
// and Chats by the room's name shows them over it, as in AI Chat. They go
// again once a chat is picked, on a click beside them, or on Escape.
function showChats(on) {
  $("app")?.classList.toggle("chats-open", on);
  $("chats-btn")?.setAttribute("aria-expanded", String(on));
}
$("chats-btn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  showChats(!$("app")?.classList.contains("chats-open"));
});
$("chats-shade")?.addEventListener("click", () => showChats(false));
$("room-list")?.addEventListener("click", (e) => {
  if (e.target.closest(".room-item") && !e.target.closest(".room-dots")) showChats(false);
});

$("attach-btn")?.addEventListener("click", () => $("file-input")?.click());
$("emoji-btn")?.addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  void toggleEmojiPanel();
});

$("file-input")?.addEventListener("change", async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = "";
  await screenAndUploadFiles(files);
});

// The one function every attachment path funnels through: the picker, and
// drag-and-drop, which used to go straight to the upload and skip the screen
// entirely. Screening at each entry point is how a new one gets missed.
async function screenAndUploadFiles(selected, { roomKey = S.activeRoom, forwarded = false } = {}) {
  if (!roomKey) return false;
  // A dropped folder arrives as a 0-byte pseudo-file, not its contents. There
  // is no directory upload here; refuse it rather than upload an empty entry.
  const files = (selected || []).filter((file) => file && file.size > 0);
  if (files.length === 0) {
    // An empty file is 0 bytes too, and was called a folder.
    if ((selected || []).length > 0) alert("Empty files and folders cannot be sent. For a folder, pick the files inside it.");
    return false;
  }

  if (isTooManyFiles(files.length)) {
    alert(describeTooManyFiles(files.length));
    return false;
  }

  const sendBtn = $("send-btn");
  const attachBtn = $("attach-btn");
  if (attachBtn) attachBtn.disabled = true;
  if (sendBtn) sendBtn.disabled = true;
  try {
    // A room shows a picture to everyone in it at once, which is what the
    // screen is for, forwarded ones too, with the checks its creator left on.
    // A direct message reaches one person, who can block the sender, so it
    // goes the way mobile sends it: unscreened.
    const checks = mediaChecksFor(S.rooms[roomKey]);
    if (checks) {
      // Every file is checked before any of them is uploaded, so a refusal
      // never leaves half a batch in the room.
      const screened = await Promise.all(files.map(async (file) => ({
        file,
        fileName: file.name,
        verdict: await scanMediaFile(file, checks),
      })));
      const decision = screenUploadBatch(screened);
      if (!decision.allowed) {
        alert(decision.reason);
        return false;
      }
    }
    for (const file of files) {
      if (!(await uploadAndSendFile(file, roomKey, { forwarded }))) return false;
    }
    return true;
  } finally {
    if (attachBtn) attachBtn.disabled = false;
    if (sendBtn) sendBtn.disabled = false;
  }
}

// A profile or room picture is broadcast to every peer, so it goes through the
// same check as an attachment, explicit and violent or graphic. Refused rather
// than uploaded, same as mobile.
async function refuseUnsafePicture(file) {
  const decision = screenUploadBatch([{ fileName: file.name, verdict: await scanMediaFile(file) }]);
  if (!decision.allowed) throw new Error(decision.reason);
}

// A key of the file's own, for a room whose keys rotate. It goes inside the
// sealed message, so the file opens only for someone who can read that.
function newFileKey() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadAndSendFile(file, roomKey = S.activeRoom, { forwarded = false } = {}) {
  const base = await getRoomDriveUrl(roomKey);
  if (!base) { alert("Could not initialize file storage."); return false; }
  const path = opaqueAttachmentPath();
  // Sealed as if the file were a room of its own, whose key is fileKey. Any
  // other room seals its files with the room key, as before.
  const fileKey = S.rooms[roomKey]?.rotates ? newFileKey() : "";
  const sealKey = fileKey || roomKey;
  try {
    // A big file goes up as a stream, sealed a frame at a time as it is read.
    // Handed over whole, the browser would hold all of it first.
    const framed = sealsInFrames(file.size);
    const body = framed
      ? sealAttachmentStream(file, sealKey)
      : await encryptAttachment(new Uint8Array(await file.arrayBuffer()), sealKey);
    const uploadResp = await fetch(base + path, { method: "PUT", body, ...(framed && { duplex: "half" }) });
    if (!uploadResp.ok) throw new Error(await uploadResp.text().catch(() => "") || "the drive did not take it");
    const fileUrl = base + path;
    const stored = Number((await fetch(fileUrl, { method: "HEAD" })).headers.get("content-length"));
    if (stored && stored !== sealedAttachmentLength(file.size)) throw new Error("the file on the drive is not the whole file");
    const resp = await chat.sendMessage(roomKey, {
      message: fileUrl, fileName: file.name, fileSize: file.size, fileEnc: true,
      ...(fileKey && { fileKey }),
      ...(forwarded && { forwarded: true }),
    });
    if (resp.sent) appendMessage(roomKey, resp.sent);
    playSound("send");
    return true;
  } catch (err) {
    alert(describeUploadFailure(file.name, err.message));
    return false;
  }
}

const msgArea = $("messages");
if (msgArea) {
  // The row of message buttons going from message to message brings nothing
  // new to look at.
  new MutationObserver((records) => {
    if (records.every((r) => [...r.addedNodes].every((n) => n === msgActions))) return;
    hydrateEncryptedMedia(msgArea);
  }).observe(msgArea, { childList: true, subtree: true });
  msgArea.addEventListener("keydown", (e) => {
    // Picking messages to forward: Enter or Space anywhere on a message picks
    // it or drops it, as a click does, and opens nothing in it: a file's
    // download or a link waits until picking ends.
    if (selectMode && (e.key === "Enter" || e.key === " ")) {
      const el = e.target.closest?.(".message");
      const msg = el && msgOf.get(el);
      if (msg) {
        e.preventDefault();
        toggleSelectedMsg(msg, el);
      }
      return;
    }
    const dlBtn = e.target.closest(".msg-file-attach-dl-btn");
    if (dlBtn && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      const url = dlBtn.getAttribute("data-file-url");
      const fname = dlBtn.getAttribute("data-file-name");
      if (url) downloadHyperFile(url, fname, dlBtn.getAttribute("data-file-enc") === "1" ? roomRefs.key(dlBtn.getAttribute("data-file-room")) : null);
      return;
    }
    const openZone = e.target.closest(".msg-file-attach-open");
    if (openZone && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      openFileAttachment(openZone.closest(".msg-file-attach"));
    }
  });
  msgArea.addEventListener("dragover", (e) => { e.preventDefault(); $("dropzone").style.display = "flex"; });
  msgArea.addEventListener("dragleave", (e) => {
    if (!msgArea.contains(e.relatedTarget)) $("dropzone").style.display = "none";
  });
  msgArea.addEventListener("drop", async (e) => {
    e.preventDefault(); $("dropzone").style.display = "none";
    // Every dropped file, through the same screen as the picker.
    await screenAndUploadFiles([...(e.dataTransfer?.files || [])]);
  });
}

$("set-avatar-input")?.addEventListener("change", (e) => pictures.pick(e.target, (picture) => {
  pendingAvatar = picture;
  $("set-avatar-preview").src = picture;
}));

$("new-room-avatar-input")?.addEventListener("change", (e) => pictures.pick(e.target, (picture) => {
  pendingRoomAvatar = picture;
  $("new-room-avatar-preview").src = picture;
}));

// Whether the page is in front of the person. In PeerSky Desktop a page behind
// another tab still reads "visible", since a tab's page has its window's
// visibility, so PeerSky marks it data-peersky-tab="hidden" and says when that
// changes (peersky-tab-visibility). The phone has no such mark.
function chatOnScreen() {
  return document.visibilityState === "visible" && document.documentElement?.dataset.peerskyTab !== "hidden";
}

// A chat on screen is read as it arrives. One left open in a hidden tab, or in
// a tab that was closed, is not on screen: its messages count as unread, as in
// any other chat, instead of passing as read with nobody looking.
function chatShownOrHidden(event) {
  timeLabels.run();
  if (chatOnScreen()) {
    // Coming back from the background can find the stream gone; a tab switch
    // in a window that stayed open cannot.
    if (event.type === "visibilitychange") connectGlobalSSE();
    const roomKey = S.activeRoom;
    const room = roomKey && S.rooms[roomKey];
    if (room) {
      room.unreadCount = 0;
      room.unreadMentions = 0;
      renderRoomList();
      updateTabTitle();
      chat.setActive(roomKey).then(() => chat.markRead(roomKey)).catch(() => {});
    }
  } else if (S.activeRoom) {
    chat.setActive(null).catch(() => {});
  }
}
document.addEventListener("visibilitychange", chatShownOrHidden);
document.addEventListener("peersky-tab-visibility", chatShownOrHidden);

// Times like "now" and "5m" are put right as they change, and at once when the
// page shows again after it was hidden or the computer slept. Only the words
// change: nothing is drawn again, so nothing moves. See lib/time-labels.js.
function refreshTimeLabels(now = Date.now()) {
  let next = Infinity;
  for (const el of document.querySelectorAll("[data-time]")) {
    const ts = Number(el.dataset.time);
    if (!(ts > 0)) continue;
    const kind = el.dataset.timeKind || "ago";
    const label = kind === "day" ? dateLabelFor(ts, now)
      : kind === "found" ? searchTimeLabel(ts, now)
        : formatTime(ts, now);
    if (el.textContent !== label) el.textContent = label;
    if (kind === "ago") next = Math.min(next, nextTimeChangeMs(ts, now));
  }
  return next;
}
const timeLabels = createTimeRefresher({ refresh: refreshTimeLabels, onScreen: chatOnScreen });
timeLabels.run();
window.addEventListener("focus", () => timeLabels.run());

// fileName: the name a picture or video from a message was sent with, which it
// downloads as. A profile or room picture has none and goes by hint.
function openMediaViewer(src, type, hint, fileName = "") {
  const overlay = $("media-viewer");
  if (!overlay) return;
  overlay.dataset.mediaSrc = src;
  overlay.dataset.mediaType = type || "image";
  overlay.dataset.mediaFilename = hint || "";
  overlay.dataset.fileName = fileName;
  const download = $("media-viewer-dl");
  if (download) download.title = type === "video" ? "Download video" : "Download picture";
  const body = $("media-viewer-body");
  body.innerHTML = "";
  if (type === "video") {
    const v = document.createElement("video");
    v.src = src; v.controls = true; v.autoplay = true;
    v.className = "media-viewer-content";
    body.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = src;
    img.className = "media-viewer-content";
    body.appendChild(img);
  }
  overlay.classList.add("open");
}

$("media-viewer")?.addEventListener("click", (e) => {
  if (e.target.id === "media-viewer" || e.target.closest("#media-viewer-close")) {
    $("media-viewer").classList.remove("open");
    $("media-viewer-body").innerHTML = "";
  }
});

// What the viewer shows is already opened, so it downloads as it is: one
// download, which PeerSky asks about and lists like any other.
$("media-viewer-dl")?.addEventListener("click", async () => {
  const overlay = $("media-viewer");
  const src = overlay?.dataset.mediaSrc;
  if (!src) return;
  try {
    let fname = overlay.dataset.fileName || "";
    // A sealed one, opened for the chat to show it.
    if (fname && /^blob:/i.test(src)) {
      downloadFrom(src, fname);
      return;
    }
    const resp = await fetch(src);
    const blob = await resp.blob();
    if (!fname) {
      const ext = blob.type.split("/")[1]?.split("+")[0] || "jpg";
      const rawHint = (overlay.dataset.mediaFilename || "").trim().replace(/[/\\?%*:|"<>]/g, "_").slice(0, 60);
      fname = rawHint ? `peerchat-${rawHint}.${ext}` : `peerchat-image.${ext}`;
    }
    downloadBlob(blob, fname);
  } catch (err) { alert("Could not download this: " + err.message); }
});

document.addEventListener("click", (e) => {
  const mentionEl = e.target.closest(".mention[data-mention]");
  if (mentionEl) {
    e.stopPropagation();
    const uname = mentionEl.dataset.mention;
    const peerId = Object.entries(S.peerProfiles).find(([, p]) => p.username === uname)?.[0];
    if (peerId) { showUserInfo(peerId, uname); return; }
    const room = S.rooms[S.activeRoom];
    const memberId = room && Object.entries(room.members || {}).find(([, m]) => m.username === uname)?.[0];
    if (memberId) { showUserInfo(memberId, uname); return; }
    return;
  }
  const img = e.target.closest(".msg-file-img");
  if (img) {
    e.preventDefault();
    e.stopPropagation();
    const tag = img.tagName.toLowerCase();
    const imgHint = S.activeRoom ? (S.rooms[S.activeRoom]?.name || "") : "";
    const fileName = img.dataset.fileName || (img.dataset.mediaKey ? displayNameFromHyperPath(img.dataset.mediaKey) : "");
    openMediaViewer(img.src, tag === "video" ? "video" : "image", imgHint, fileName);
    return;
  }
  const av = e.target.closest(".modal.open img.avatar-lg");
  if (av && av.src && (av.src.startsWith("data:image/") || av.src.startsWith("blob:"))) {
    e.stopPropagation();
    let avHint = "";
    if (e.target.closest("#room-info-modal")) avHint = $("ri-name")?.textContent || "";
    else if (e.target.closest("#user-info-modal")) avHint = $("ui-name")?.textContent || "";
    else if (e.target.closest("#settings-modal")) avHint = S.profile?.username || "";
    openMediaViewer(_blobToDataCache.get(av.src) || av.src, "image", avHint);
  }
});

// Scroll-to-bottom button logic
const scrollBtn = $("scroll-to-bottom");
const messagesContainer = $("messages");

if (messagesContainer && scrollBtn) {
  messagesContainer.addEventListener("scroll", () => {
    const { scrollTop, scrollHeight, clientHeight } = messagesContainer;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    // Show button if scrolled up more than 300px from bottom
    if (distanceFromBottom > 300) {
      scrollBtn.style.display = "flex";
    } else {
      scrollBtn.style.display = "none";
    }
  });

  scrollBtn.addEventListener("click", () => {
    stickToBottom(messagesContainer, { smooth: true });
    scrollBtn.style.display = "none";
  });
}

// The message box grows with a reply being written or more lines, and takes
// that height from the messages. Whoever was reading the newest message keeps
// it in view above the box.
const chatFoot = document.querySelector(".chat-foot");
if (messagesContainer && chatFoot && typeof ResizeObserver === "function") {
  let footHeight = chatFoot.offsetHeight;
  new ResizeObserver(() => {
    const height = chatFoot.offsetHeight;
    const grew = height - footHeight;
    footHeight = height;
    if (grew <= 0) return;
    const { scrollTop, scrollHeight, clientHeight } = messagesContainer;
    if (scrollHeight - scrollTop - clientHeight - grew < 48) messagesContainer.scrollTop += grew;
  }).observe(chatFoot);
}

// The bar between the chats and the conversation (lib/chat-list-width.js).
// A drag or an arrow key moves it, a double click or Enter puts it back, and
// the width is kept on this computer. Whoever was reading the newest message
// keeps it in view while the conversation gets wider or narrower.
const chatList = $("sidebar");
const chatListBar = $("chat-list-resizer");
if (chatList && chatListBar) {
  const pageWidth = () => document.documentElement.clientWidth || window.innerWidth || 0;
  const listWidth = () => Math.round(chatList.getBoundingClientRect().width);
  const showValue = () => {
    chatListBar.setAttribute("aria-valuemin", String(MIN_WIDTH));
    chatListBar.setAttribute("aria-valuemax", String(maxWidth(pageWidth())));
    const now = listWidth();
    if (now > 0) chatListBar.setAttribute("aria-valuenow", String(now));
  };
  const setWidth = (width) => {
    const box = messagesContainer;
    const atNewest = !!box && box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    if (width == null) chatList.style.removeProperty("--chat-list-width");
    else chatList.style.setProperty("--chat-list-width", `${clampWidth(width, pageWidth())}px`);
    if (atNewest) box.scrollTop = box.scrollHeight;
    showValue();
  };
  const kept = readWidth(localStorage);
  if (kept != null) chatList.style.setProperty("--chat-list-width", `${kept}px`);

  let drag = null;
  let frame = 0;
  chatListBar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // Whatever had the keys keeps them: a message being written goes on.
    e.preventDefault();
    drag = { pointerId: e.pointerId, startX: e.clientX, startWidth: listWidth(), x: e.clientX };
    chatListBar.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing-chat-list");
  });
  chatListBar.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.x = e.clientX;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (drag) setWidth(drag.startWidth + drag.x - drag.startX);
    });
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const moved = drag.x !== drag.startX;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    if (moved) setWidth(drag.startWidth + drag.x - drag.startX);
    drag = null;
    document.body.classList.remove("resizing-chat-list");
    if (moved) saveWidth(localStorage, listWidth());
  };
  chatListBar.addEventListener("pointerup", endDrag);
  chatListBar.addEventListener("pointercancel", endDrag);
  chatListBar.addEventListener("lostpointercapture", endDrag);
  chatListBar.addEventListener("dblclick", () => {
    setWidth(null);
    saveWidth(localStorage, null);
  });
  chatListBar.addEventListener("keydown", (e) => {
    const next = widthForKey(e.key, listWidth(), pageWidth(), { shift: e.shiftKey });
    if (next === undefined) return;
    e.preventDefault();
    setWidth(next);
    saveWidth(localStorage, next == null ? null : listWidth());
  });
  chatListBar.addEventListener("focus", showValue);
  window.addEventListener("resize", showValue);
}

init();
