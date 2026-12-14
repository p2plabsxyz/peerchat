// What a message reads as in one line: on the chat list, and in search
// results. A picture is "Photo", a video "Video" and any other file its name,
// never the address the file is kept at, which means nothing to anyone and
// opens only sealed bytes. Anything else reads as it was written.
import { attachmentKind } from "./render-rules.js";

// Kept in step with isImageFile and isVideoFile in app.js, which decide how a
// file shows in the chat.
const IMAGE_EXT = /\.(jpg|jpeg|png|gif|webp|svg|avif|heic|heif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|ogg|m4v|mkv|avi|3gp)$/i;

// Where PeerChat keeps a sealed file: a time and random hex, so the address
// alone says nothing of what the file is.
const SEALED_FILE_URL = /^hyper:\/\/[^/\s]+\/\d+-[0-9a-f]{16}\.bin$/i;

export function fileKind(name) {
  if (IMAGE_EXT.test(name || "")) return "image";
  if (VIDEO_EXT.test(name || "")) return "video";
  return "file";
}

export function fileLabel(name) {
  const kind = fileKind(name);
  return kind === "image" ? "Photo" : kind === "video" ? "Video" : name;
}

export function previewText(msg) {
  if (!msg) return "";
  const text = typeof msg.message === "string" ? msg.message : "";
  if (attachmentKind(text, msg)) return fileLabel(msg.fileName);
  // A preview kept from before previews named files holds only the address.
  if (SEALED_FILE_URL.test(text.trim())) return "File";
  return text;
}

// What the chat list shows of words typed and not sent, after "Draft:": the
// first line with words in it, as long as a last message there, never cut
// through a character. Only spaces is no draft.
export function draftPreview(text) {
  if (typeof text !== "string") return "";
  const line = /\S[^\r\n\u2028\u2029]*/.exec(text)?.[0] || "";
  return Array.from(line.slice(0, 120)).slice(0, 60).join("").trimEnd();
}

// The chat list's line for a chat's last message: who wrote it, "You" for any
// of this person's devices, then what it says. The backend keeps the name it
// was sent under, so a list read again would show your own name otherwise.
export function previewLine(last, own = false) {
  if (!last) return "";
  return `${own ? "You" : (last.senderName || last.sender)}: ${previewText(last)}`;
}

// A chat's last message, as the chat list keeps it.
export function lastMessageOf(msg) {
  return {
    sender: msg.sender,
    senderName: msg.senderName,
    message: previewText(msg).slice(0, 120),
    timestamp: msg.timestamp,
  };
}

// The last message a chat keeps when another comes: the newest. The list
// shows it and sorts by it. One that comes late, as history does from a
// device that was away, is older: it goes in the chat and leaves the list as
// it is. A sender's clock ahead of ours counts as now, or it would hold its
// chat above newer ones.
export function newestLastMessage(shown, next, now = Date.now()) {
  const at = Number.isFinite(next.timestamp) ? Math.min(next.timestamp, now) : now;
  const shownAt = Number(shown?.timestamp);
  if (Number.isFinite(shownAt) && Math.min(shownAt, now) > at) return shown;
  return { ...next, timestamp: at };
}

// A kept last message that is only an address, as every file's was before
// previews named files. Read again from the chat's history, it gets its name.
export function previewNeedsName(last) {
  return typeof last?.message === "string" && /^hyper:\/\/\S+$/i.test(last.message.trim());
}
