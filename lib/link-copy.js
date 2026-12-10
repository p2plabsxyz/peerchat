// What Copy Link copies from a link in a message: its own address, the way
// the message has it. It is read from the link's href, never from the words
// shown, and never from a.href, which lowercases an ipfs:// address and breaks
// its CID. Only the kinds of link PeerChat makes are offered.
const COPYABLE = new Set([
  "http:", "https:", "hyper:", "ipfs:", "ipns:", "peersky:", "hs:", "bt:", "bittorrent:", "magnet:", "mailto:",
]);
// As long as a message can be.
export const MAX_COPIED_LINK = 65536;

// { text, email } to copy, or null for anything else. An email link copies the
// address on its own.
export function copyableLink(href) {
  if (typeof href !== "string" || !href || href.length > MAX_COPIED_LINK) return null;
  // No spaces or control characters: linkify never puts them in an address.
  if (/[\s\u0000-\u001f\u007f]/.test(href)) return null;
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const scheme = url.protocol.toLowerCase();
  if (!COPYABLE.has(scheme)) return null;
  if (scheme === "mailto:") {
    const address = href.slice("mailto:".length);
    return address ? { text: address, email: true } : null;
  }
  return { text: href, email: false };
}
