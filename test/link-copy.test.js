// A link in a message can be copied from its menu. Right-clicking one offered
// only Copy Text.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { copyableLink, MAX_COPIED_LINK } from "../lib/link-copy.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

describe("copying a link", () => {
  it("copies the address of every kind of link PeerChat makes, as it is", () => {
    for (const href of [
      "https://example.com/docs?a=1&b=2",
      "http://example.com/",
      "hyper://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuv/notes.md",
      // A CID is case sensitive; a.href would have lowercased it.
      "ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG/readme",
      "ipns://example.com/",
      "peersky://p2p/peerchat/",
      "hs://abc123",
      "magnet:?xt=urn:btih:abc",
    ]) {
      assert.deepEqual(copyableLink(href), { text: href, email: false }, href);
    }
  });

  it("copies an email link's address on its own", () => {
    assert.deepEqual(copyableLink("mailto:ada@example.com"), { text: "ada@example.com", email: true });
    assert.equal(copyableLink("mailto:"), null);
  });

  it("offers nothing for any other kind of address", () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "blob:peersky://p2p/abc",
      "file:///etc/hosts",
      "#",
      "",
      "not a url",
      "https://example.com/a b",
      "https://example.com/\nx",
      "https://example.com/" + "a".repeat(MAX_COPIED_LINK),
      null,
      undefined,
      42,
    ]) {
      assert.equal(copyableLink(href), null, String(href).slice(0, 40));
    }
  });

  it("is in the message menu, for a link in the text or its preview card", () => {
    assert.match(html, /<button data-action="copy-msg">Copy Text<\/button>\s*<button data-action="copy-link" style="display:none">Copy Link<\/button>/);
    const menu = between("function showMsgMenu(", "\n}\n");
    // From the href, never from the words shown or a.href.
    assert.match(menu, /copyableLink\(e\.target\?\.closest\?\.\("\.msg-bubble-body a\[href\], a\.link-preview\[href\]"\)\?\.getAttribute\("href"\)\)/);
    assert.match(menu, /const link = file \? null :/);
    assert.match(menu, /copyLink\.style\.display = link \? "" : "none";/);
    assert.match(menu, /copyLink\.textContent = link\?\.email \? "Copy Email Address" : "Copy Link";/);
    assert.doesNotMatch(menu, /\.href\b(?!\])/);
    assert.match(app, /if \(action === "copy-link" && menu\._link\) copyText\(menu\._link\);/);
  });
});
