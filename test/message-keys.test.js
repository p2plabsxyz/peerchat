// A keyboard reaches a message's React, Reply and More. Each bubble takes the
// focus and the one row of buttons comes to it, so Tab goes bubble, React,
// Reply, More, and Escape out of the picker or the menu goes back to the
// button that opened it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { messageLabel, rowStays, stepTo } from "../lib/message-keys.js";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const app = await read("../app.js");
const css = await read("../styles.css");

function between(start, end) {
  const from = app.indexOf(start);
  assert.ok(from >= 0, `${start} is there`);
  return app.slice(from, app.indexOf(end, from));
}

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

describe("what a screen reader calls a message", () => {
  const now = new Date(2026, 11, 14, 18, 0).getTime();

  it("is who sent it and the time, for one sent today", () => {
    const ts = new Date(2026, 11, 14, 15, 42).getTime();
    assert.equal(messageLabel("Test Ada", ts, now), `Test Ada, ${clock(ts)}`);
    assert.equal(messageLabel("You", ts, now), `You, ${clock(ts)}`);
  });

  it("adds the day for an older one, and the year for one from another year", () => {
    const ts = new Date(2026, 11, 12, 9, 5).getTime();
    const day = new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
    assert.equal(messageLabel("Test Ben", ts, now), `Test Ben, ${day}, ${clock(ts)}`);
    const old = new Date(2025, 0, 3, 9, 5).getTime();
    const dated = new Date(old).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
    assert.equal(messageLabel("Test Ben", old, now), `Test Ben, ${dated}, ${clock(old)}`);
  });

  it("never goes stale the way 5m does, and is only the name with no time", () => {
    const ts = new Date(2026, 11, 14, 17, 55).getTime();
    assert.equal(messageLabel("Test Ada", ts, now), messageLabel("Test Ada", ts, now + 60_000));
    assert.equal(messageLabel("Test Ada", 0, now), "Test Ada");
    assert.equal(messageLabel("Test Ada", "soon", now), "Test Ada");
    assert.equal(messageLabel("", undefined, now), "Someone");
  });
});

describe("the arrow keys in the picker and the menu", () => {
  it("move to the next and the one before, round the ends", () => {
    assert.equal(stepTo(6, 0, "ArrowRight"), 1);
    assert.equal(stepTo(6, 5, "ArrowRight"), 0);
    assert.equal(stepTo(6, 0, "ArrowLeft"), 5);
    assert.equal(stepTo(5, 2, "ArrowDown"), 3);
    assert.equal(stepTo(5, 0, "ArrowUp"), 4);
  });

  it("go to the ends with Home and End, and start at an end with nothing focused", () => {
    assert.equal(stepTo(5, 3, "Home"), 0);
    assert.equal(stepTo(5, 1, "End"), 4);
    assert.equal(stepTo(5, -1, "ArrowDown"), 0);
    assert.equal(stepTo(5, -1, "ArrowUp"), 4);
  });

  it("leave every other key alone", () => {
    for (const key of ["Enter", " ", "Tab", "Escape", "a"]) assert.equal(stepTo(5, 2, key), -1);
    assert.equal(stepTo(0, -1, "ArrowDown"), -1);
  });
});

describe("the row under the pointer and the keyboard", () => {
  // Stand-ins for the page: what holds what.
  const node = (name, parent = null) => ({
    name,
    parent,
    contains(other) {
      for (let at = other; at; at = at.parent) if (at === this) return true;
      return false;
    },
  });
  const message = node("message");
  const bubble = node("bubble", message);
  const row = node("row", bubble);
  const react = node("React", row);
  const link = node("link", bubble);
  const elsewhere = node("message box");

  it("stays while one of its buttons has the focus, which a move would drop", () => {
    assert.equal(rowStays({ active: react, row, holder: message, byKeyboard: false }), true);
    assert.equal(rowStays({ active: react, row, holder: message, byKeyboard: true }), true);
  });

  it("stays on a message reached by Tab, and follows the pointer after a click", () => {
    assert.equal(rowStays({ active: bubble, row, holder: message, byKeyboard: true }), true);
    assert.equal(rowStays({ active: link, row, holder: message, byKeyboard: true }), true);
    assert.equal(rowStays({ active: bubble, row, holder: message, byKeyboard: false }), false);
  });

  it("follows the pointer while the focus is anywhere else", () => {
    assert.equal(rowStays({ active: elsewhere, row, holder: message, byKeyboard: true }), false);
    assert.equal(rowStays({ active: null, row, holder: message, byKeyboard: false }), false);
    assert.equal(rowStays({ active: bubble, row, holder: null, byKeyboard: true }), false);
  });
});

describe("the page", () => {
  it("lets Tab reach each bubble, and names it", () => {
    const make = between("function makeMsgEl(", "const msgOf = ");
    assert.match(make, /bubble\.tabIndex = 0;/);
    assert.match(make, /bubble\.setAttribute\("role", "article"\);/);
    assert.match(make, /bubble\.setAttribute\("aria-label", messageLabel\(displayName, msg\.timestamp\)\);/);
    // Its words are read after the name.
    assert.match(make, /textNode\.id = `msg-body-\$\{\+\+msgBodyIds\}`;/);
    assert.match(make, /bubble\.setAttribute\("aria-describedby", textNode\.id\);/);
    // Still no buttons of its own: a long room stays light.
    assert.doesNotMatch(make, /msg-action-btn/);
  });

  it("reads a file's name, not only what its buttons do", () => {
    const card = between("function fileAttachHtml(", "let emojiKeywordsJsonPromise");
    assert.match(card, /role="link" tabindex="0" aria-label="Open \$\{escN\} in new tab"/);
    assert.match(card, /role="button" tabindex="0" aria-label="Load \$\{escN\}"/);
    assert.equal(card.match(/aria-label="Download \$\{escN\}"/g)?.length, 2);
    assert.doesNotMatch(card, /aria-label="(Open file in new tab|Load media|Download file)"/);
  });

  it("brings the row to the bubble with the focus, and keeps it there for the keyboard", () => {
    const row = between("const msgOf = ", "function scrollToMsg(");
    assert.match(row, /\$\("messages"\)\?\.addEventListener\("focusin", \(e\) => \{\s+const el = e\.target\.closest\?\.\("\.message"\);\s+if \(el && msgOf\.has\(el\)\) showMsgActions\(el\);/);
    assert.match(row, /if \(rowStays\(\{ active, row: msgActions, holder: msgActionsAt, byKeyboard: active\?\.matches\?\.\(":focus-visible"\) \}\)\) return;\s+showMsgActions\(el\);/);
    assert.match(css, /\.message:hover \.msg-actions,\s+\.message:focus-within \.msg-actions \{ display: flex; \}/);
    // A ring for Tab, none for a click, and picked messages still tell apart.
    assert.match(css, /\.msg-bubble:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 3px; \}/);
    assert.match(css, /\.message\.selected \.msg-bubble \{[^}]*box-shadow: 0 0 0 2px var\(--accent\);/);
  });

  it("remembers the button that opened the picker or the menu", () => {
    const row = between("const msgOf = ", "function scrollToMsg(");
    for (const label of ["React", "More"]) {
      const add = row.slice(row.indexOf(`add("${label}", `), row.indexOf("});", row.indexOf(`add("${label}", `)));
      assert.match(add, /msgFocusBack = \{ el, id: String\(msg\.id \|\| ""\), btn: b \};/, label);
    }
    // A right click, or the menu key, on a bubble comes back to the bubble.
    assert.match(app, /if \(selectMode\) return;\s+msgFocusBack = \{ el, id: String\(msg\.id \|\| ""\), btn: null \};\s+showMsgMenu\(e, msg\);/);
  });

  it("puts the focus in the picker and the menu, where the arrows and Tab work", () => {
    const picker = between("function showReactPicker(", "\n}\n");
    assert.match(picker, /picker\.addEventListener\("keydown", \(e\) => popupKeys\(e, picker, closeReactPicker\)\);\s+picker\.querySelector\("button"\)\?\.focus\(\);/);
    assert.match(picker, /if \(e\.detail === 0\) focusBackToMsg\(\);/);
    assert.match(between("function showMsgMenu(", "\n}\n"), /openMenuAt\(menu, e\.clientX, e\.clientY\);\s+shownItems\(menu\)\[0\]\?\.focus\(\);/);
    assert.match(app, /\$\("msg-menu"\)\?\.addEventListener\("keydown", \(e\) => popupKeys\(e, \$\("msg-menu"\), /);
    const keys = between("function popupKeys(", "\n}\n");
    assert.match(keys, /if \(e\.key === "Tab"\) \{\s+close\(\);\s+focusBackToMsg\(\);\s+return;/);
    assert.match(keys, /stepTo\(items\.length, items\.indexOf\(document\.activeElement\), e\.key\)/);
  });

  it("closes the picker or the menu first on Escape, back to where it came from", () => {
    const escape = between('document.addEventListener("keydown", (e) => {\n  if (e.key === "Escape") {', "\n});\n");
    assert.match(escape, /if \(_activeReactPicker \|\| msgMenu\?\.classList\.contains\("open"\)\) \{\s+closeReactPicker\(\);\s+msgMenu\?\.classList\.remove\("open"\);\s+focusBackToMsg\(\);/);
    assert.ok(escape.indexOf("focusBackToMsg()") < escape.indexOf('$("media-viewer")'), "before anything behind it");
  });

  it("gives the focus back after a choice made by keyboard, and shows Info by the menu", () => {
    const menu = between('$("msg-menu")?.addEventListener("click"', "\n});\n");
    assert.match(menu, /const byKeyboard = e\.detail === 0;/);
    assert.match(menu, /showMsgInfo\(byKeyboard \? \{ clientX: menuRect\.left, clientY: menuRect\.top \} : e, msg\)/);
    assert.match(menu, /if \(byKeyboard && action !== "react" && action !== "reply"\) focusBackToMsg\(\);/);
  });

  it("keeps the focus on its message when the chat is drawn again", () => {
    const render = between("function renderMessages(", "function mergeWithHistory(");
    assert.ok(render.indexOf("const keptFocus = focusedMessage(container);") < render.indexOf('container.innerHTML = "";'));
    assert.match(render, /if \(keptFocus\) focusMessage\(keptFocus, \{ preventScroll: true \}\);/);
    // The bubble takes it first, as the row shows only on a message with the
    // focus or the pointer, and a button that does not show takes no focus.
    const back = between("function focusMessage(", "\n}\n");
    assert.match(back, /bubble\.focus\(options\);\s+if \(btn && !selectMode\) \{\s+showMsgActions\(at\);\s+btn\.focus\(options\);/);
  });

  it("picks messages to forward with Enter or Space, and opens nothing while picking", () => {
    const keys = between('msgArea.addEventListener("keydown"', "\n  });\n");
    const pick = keys.indexOf('if (selectMode && (e.key === "Enter" || e.key === " ")) {');
    assert.ok(pick >= 0, "picks on Enter or Space");
    // Before a file's download or open zone take the key.
    assert.ok(pick < keys.indexOf(".msg-file-attach-dl-btn"));
    assert.ok(pick < keys.indexOf(".msg-file-attach-open"));
    assert.match(keys, /const el = e\.target\.closest\?\.\("\.message"\);\s+const msg = el && msgOf\.get\(el\);\s+if \(msg\) \{\s+e\.preventDefault\(\);\s+toggleSelectedMsg\(msg, el\);\s+\}\s+return;/);
  });

  it("does not look for new pictures each time the row moves", () => {
    assert.match(app, /if \(records\.every\(\(r\) => \[\.\.\.r\.addedNodes\]\.every\(\(n\) => n === msgActions\)\)\) return;\s+hydrateEncryptedMedia\(msgArea\);/);
  });
});
