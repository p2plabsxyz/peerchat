// Clicking a .txt someone sent opened a blob: tab of no known type, which
// saved the file under the blob's id, with no name and no extension.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mimeFromName, openAction } from "../lib/file-open.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

describe("opening a file sent in a chat", () => {
  it("types a text file as text, and pictures and videos as before", () => {
    assert.equal(mimeFromName("notes.txt"), "text/plain;charset=utf-8");
    assert.equal(mimeFromName("README.MD"), "text/plain;charset=utf-8");
    assert.equal(mimeFromName("data.json"), "text/plain;charset=utf-8");
    assert.equal(mimeFromName("cat.png"), "image/png");
    assert.equal(mimeFromName("clip.mp4"), "video/mp4");
    assert.equal(mimeFromName("archive.zip"), "application/octet-stream");
    assert.equal(mimeFromName("no-extension"), "application/octet-stream");
    assert.equal(mimeFromName(".txt"), "application/octet-stream");
    assert.equal(mimeFromName(undefined), "application/octet-stream");
  });

  it("opens text in a tab and saves anything else under its own name", () => {
    assert.equal(openAction("notes.txt"), "tab");
    assert.equal(openAction("log.LOG"), "tab");
    for (const name of ["archive.zip", "paper.pdf", "song.mp3", "page.html", "drawing.svg", "feed.xml", "no-extension", ""]) {
      assert.equal(openAction(name), "save", name);
    }
  });

  it("never opens HTML, SVG or XML as a page of PeerChat's own origin", () => {
    for (const name of ["page.html", "page.htm", "drawing.svg", "feed.xml", "page.xhtml"]) {
      assert.notEqual(openAction(name), "tab", name);
      assert.ok(!/html|xml|svg/.test(openAction(name) === "tab" ? mimeFromName(name) : ""), name);
    }
  });

  it("opens a decrypted file by its name, never the blob as it is", () => {
    const open = between("function openFileAttachment(", "\nfunction isHyperFileUrl(");
    assert.match(open, /if \(src && wrap\.isConnected\) openDecrypted\(src, name\);/);
    assert.doesNotMatch(open, /\.then\(\(src\) => window\.open\(src\)\)/);
    assert.match(open, /a\.download = sanitizeDownloadFilename\(name\)/);
    assert.match(app, /import \{ mimeFromName, openAction \} from "\.\/lib\/file-open\.js";/);
  });
});
