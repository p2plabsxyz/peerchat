import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { applyInlineFormatting, findLinks, readHeading, splitCodeFences } from "../lib/message-format.js";

describe("message formatting", () => {
  it("splits fenced code from prose, dropping the language name", () => {
    assert.deepEqual(splitCodeFences("look:\n```js\nconst a = 1\n  return a\n```\nthen"), [
      { code: false, text: "look:" },
      { code: true, text: "const a = 1\n  return a" },
      { code: false, text: "then" }
    ]);
    // Unclosed, it stays as typed.
    assert.deepEqual(splitCodeFences("a ``` b"), [{ code: false, text: "a ``` b" }]);
  });

  it("reads #, ## and ### as headings, and nothing else", () => {
    assert.deepEqual(readHeading("# One"), { level: 1, text: "One" });
    assert.deepEqual(readHeading("### Three"), { level: 3, text: "Three" });
    assert.equal(readHeading("#### Four").level, 0);
    assert.equal(readHeading("#hashtag").level, 0);
  });

  it("formats bold, both italics and strikethrough", () => {
    assert.equal(
      applyInlineFormatting("**b** *i* _u_ ~s~"),
      "<strong>b</strong> <em>i</em> <em>u</em> <del>s</del>"
    );
  });

  it("reads nothing inside code, and marks the code as copyable", () => {
    assert.equal(
      applyInlineFormatting("`**c**`"),
      '<code class="msg-inline-code" title="Click to copy">**c**</code>'
    );
  });

  // Stray marks are everywhere in plain writing: sums, file names, footnotes.
  it("leaves marks that do not pair, or sit inside a word, as they are", () => {
    assert.equal(applyInlineFormatting("snake_case_name, 5 * 3 * 2, and a*b"), "snake_case_name, 5 * 3 * 2, and a*b");
  });

  it("wires copying and makes links from findLinks", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    assert.match(app, /textNode\.innerHTML = linkify\(msg\.message, msg\);\s+wireCodeCopy\(textNode\);/);
    assert.match(app, /for \(const \{ start, end, url \} of findLinks\(text\)\)/);
  });

  it("keeps closing marks out of links", () => {
    assert.deepEqual(findLinks("see https://example.com/a. Then **hyper://abc**, ok?").map((link) => link.url),
      ["https://example.com/a", "hyper://abc"]);
  });

  // `hyper://` showed as a link with a backtick each side of it.
  it("makes no link inside inline code, so the code shows as code", () => {
    const line = "Publish it as a public `hyper://` site, or `see https://example.com` and https://example.org";
    assert.deepEqual(findLinks(line).map((link) => link.url), ["https://example.org"]);
    assert.equal(
      applyInlineFormatting("Publish it as a public `hyper://` site"),
      'Publish it as a public <code class="msg-inline-code" title="Click to copy">hyper://</code> site'
    );
  });

  it("ends a link where inline code starts", () => {
    const line = "https://example.com`npm i` then a@example.com";
    assert.deepEqual(findLinks(line), [
      { start: 0, end: 19, url: "https://example.com" },
      { start: 32, end: 45, url: "a@example.com" }
    ]);
  });

  it("still links where backticks do not pair", () => {
    assert.deepEqual(findLinks("it's `odd: hyper://abc").map((link) => link.url), ["hyper://abc"]);
    assert.deepEqual(findLinks(""), []);
  });
});
