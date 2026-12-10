// Long messages open with Read more, on the desktop as on the phone.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isLongMessage, READ_MORE_CHARS, READ_MORE_LINES } from "../lib/read-more.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

describe("read more", () => {
  it("a message is long past 600 characters or 12 lines", () => {
    assert.equal(isLongMessage("x".repeat(READ_MORE_CHARS)), false);
    assert.equal(isLongMessage("x".repeat(READ_MORE_CHARS + 1)), true);
    assert.equal(isLongMessage(Array(READ_MORE_LINES).fill("line").join("\n")), false);
    assert.equal(isLongMessage(Array(READ_MORE_LINES + 1).fill("line").join("\n")), true);
    assert.equal(isLongMessage(""), false);
    assert.equal(isLongMessage(null), false);
    assert.equal(isLongMessage({ length: 10000 }), false);
  });

  it("a long text message is cut with a Read more button that opens and closes it", () => {
    assert.match(app, /isLongMessage\(msg\.message\) && !textNode\.querySelector\(/);
    assert.match(app, /more\.textContent = open \? "Show less" : "Read more";/);
    assert.match(app, /more\.setAttribute\("aria-expanded", String\(open\)\);/);
    assert.match(app, /more\.setAttribute\("aria-controls", textNode\.id\);/);
    // Opened messages stay open when the chat is drawn again.
    assert.match(app, /openedLongMessages\.(add|delete)\(/);
    assert.match(css, /\.msg-bubble-body\.msg-collapsed \{[^}]*max-height:/);
  });
});
