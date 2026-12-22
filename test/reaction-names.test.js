// Who reacted shows on a reaction when it is pointed at or reached with Tab,
// as a long press shows it on the phone.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { NAMES_SHOWN, whoReacted } from "../lib/reaction-names.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const own = new Set(["aaaaaaaa", "bbbbbbbb"]);
const names = { cccccccc: "Test Cy (now)" };
const options = { isOwn: (id) => own.has(id), nameOf: (user) => names[user.peerId] || user.username };
const user = (peerId, username) => ({ peerId, username });

describe("who reacted", () => {
  it("names you first, once for all your devices, and the others by the name they go by now", () => {
    const users = [user("cccccccc", "Test Cy"), user("aaaaaaaa", "Test Ada"), user("dddddddd", "Test Dee"), user("bbbbbbbb", "Test Ada")];
    assert.equal(whoReacted(users, options), "You, Test Cy (now), Test Dee");
  });

  it("names only the others when you have not reacted", () => {
    assert.equal(whoReacted([user("dddddddd", "Test Dee")], options), "Test Dee");
  });

  it("counts the rest past the first few", () => {
    const many = Array.from({ length: NAMES_SHOWN + 3 }, (_, i) => user(`e${i}`, `Test ${i}`));
    const text = whoReacted([user("aaaaaaaa", "Test Ada"), ...many], options);
    assert.ok(text.startsWith("You, Test 0, "));
    assert.ok(text.endsWith(`Test ${NAMES_SHOWN - 2} and 4 more`));
    assert.equal(whoReacted(many.slice(0, NAMES_SHOWN), options).includes("more"), false);
  });
});

describe("a reaction's bubble", () => {
  const bubbles = app.slice(app.indexOf("function renderReactionBubbles("), app.indexOf("function updateReactionBubblesFor("));

  it("shows the names on hover and on focus, and reads them out", () => {
    assert.match(bubbles, /who\.className = "reaction-who";/);
    assert.match(bubbles, /who\.setAttribute\("aria-hidden", "true"\);/);
    assert.match(bubbles, /b\.setAttribute\("aria-description", names\);/);
    for (const on of ["mouseenter", "focus"]) assert.match(bubbles, new RegExp(`b\\.addEventListener\\("${on}", \\(\\) => showWhoReacted\\(b, who\\)\\);`));
    for (const off of ["mouseleave", "blur"]) assert.match(bubbles, new RegExp(`b\\.addEventListener\\("${off}", \\(\\) => b\\.classList\\.remove\\("show-who"\\)\\);`));
    assert.doesNotMatch(bubbles, /\.title = /);
    assert.match(css, /\.reaction-bubble\.show-who \.reaction-who \{ display: block; \}/);
  });

  it("keeps the names inside the chat, below the bubble at the top", () => {
    assert.match(bubbles, /bubble\.classList\.toggle\("who-below", at\.top - who\.offsetHeight - 6 < box\.top\);/);
    assert.match(bubbles, /bubble\.classList\.toggle\("who-end", at\.left \+ who\.offsetWidth > box\.right - 4\);/);
  });
});
