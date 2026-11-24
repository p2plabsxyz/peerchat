// What a file sent in a chat opens as. An encrypted file is decrypted into a
// blob typed by its name. Pictures and videos show in the chat. A text file
// opens in a tab as text. Anything else is saved under its own name: opened
// as a blob of no known type, it was saved under the blob's id instead, with
// no name and no extension.

// Pictures and videos, shown in the chat.
const MEDIA = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogg: "video/ogg",
};

// Opened in a tab, as plain text whatever they hold, so nothing in them runs.
// HTML, SVG and XML never are: a blob made here would open with PeerChat's
// own origin.
const TEXT = new Set(["txt", "text", "md", "markdown", "log", "csv", "tsv", "json", "yaml", "yml", "toml", "ini"]);
const PLAIN_TEXT = "text/plain;charset=utf-8";

function extension(name) {
  const base = typeof name === "string" ? name.trim().split(/[\\/]/).pop() : "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

// The type a decrypted file's blob gets.
export function mimeFromName(name) {
  const ext = extension(name);
  if (TEXT.has(ext)) return PLAIN_TEXT;
  return MEDIA[ext] || "application/octet-stream";
}

// "tab" to open it in a tab, or "save" to save it under its own name.
export function openAction(name) {
  return TEXT.has(extension(name)) ? "tab" : "save";
}
