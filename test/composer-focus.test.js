// Typing in the emoji search kept losing the focus to the message box: a new
// chat's refresh asks for the message box every two seconds for its first 40.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isTextField, mayFocusComposer } from "../lib/composer-focus.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const picker = readFileSync(new URL("../lib/emoji-picker.js", import.meta.url), "utf8");
const sliceOf = (text) => (start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
const between = sliceOf(app);
const inPicker = sliceOf(picker);

const input = { tagName: "TEXTAREA", disabled: false };
const emojiSearch = { tagName: "INPUT", type: "search" };
const roomSearch = { tagName: "INPUT", type: "text" };

describe("the message box takes the focus", () => {
  it("only when nothing else is being typed in", () => {
    assert.equal(mayFocusComposer({ active: null, input }), true);
    assert.equal(mayFocusComposer({ active: { tagName: "BODY" }, input }), true);
    assert.equal(mayFocusComposer({ active: { tagName: "BUTTON" }, input }), true);
    assert.equal(mayFocusComposer({ active: input, input }), true);
    assert.equal(mayFocusComposer({ active: emojiSearch, input }), false);
    assert.equal(mayFocusComposer({ active: roomSearch, input }), false);
    assert.equal(mayFocusComposer({ active: { tagName: "DIV", isContentEditable: true }, input }), false);
    assert.equal(mayFocusComposer({ active: null, input, modalOpen: true }), false);
    assert.equal(mayFocusComposer({ active: null, input: { ...input, disabled: true } }), false);
    assert.equal(mayFocusComposer({ active: null, input: null }), false);
  });

  it("tells a field from a button or a box to tick", () => {
    assert.equal(isTextField({ tagName: "INPUT" }), true);
    assert.equal(isTextField({ tagName: "input", type: "SEARCH" }), true);
    assert.equal(isTextField({ tagName: "INPUT", type: "checkbox" }), false);
    assert.equal(isTextField({ tagName: "SELECT" }), true);
    assert.equal(isTextField({ tagName: "BUTTON" }), false);
    assert.equal(isTextField(null), false);
  });

  it("when a chat opens or the box opens up, not on every refresh of the chat", () => {
    const gate = between("function applyDMComposerGate(", "\n}\n");
    assert.match(gate, /^function applyDMComposerGate\(roomKey, \{ focus = false \} = \{\}\) \{/);
    assert.match(gate, /const opened = messageInput\.disabled;\s*messageInput\.disabled = false;/);
    assert.match(gate, /if \(focus \|\| opened\) queueMicrotask\(\(\) => focusMessageInput\(\)\);/);
    assert.doesNotMatch(gate, /messageInput\?*\.focus\(\)/);
    const open = between("async function openRoom(", "\n}\n");
    assert.equal(open.match(/applyDMComposerGate\(roomKey, \{ focus: true \}\);/g)?.length, 2);
    // The refresh every two seconds keeps the gate up to date without the focus.
    const refresh = between("const syncCheck = setInterval(", "}, 2000);");
    assert.match(refresh, /applyDMComposerGate\(roomKey\);/);
    assert.match(between("function focusMessageInput(", "\n}\n"), /mayFocusComposer\(\{ active, input, modalOpen: !!document\.querySelector\("\.modal\.open"\) \}\)/);
  });
});

describe("the emoji search", () => {
  it("keeps Enter from sending the message, and picks the first emoji found", () => {
    const keys = inPicker('search.addEventListener("keydown"', "\n  });");
    assert.match(keys, /if \(e\.key === "Enter" && !e\.isComposing\) \{\s*e\.preventDefault\(\);\s*\(results\.hidden \? groupList : results\)\.querySelector\("\.emoji-cell"\)\?\.click\(\);/);
  });

  it("closes on Escape before anything behind it, back to the message box", () => {
    const keys = inPicker('search.addEventListener("keydown"', "\n  });");
    assert.match(keys, /e\.key === "Escape"\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*close\(\);/);
    assert.doesNotMatch(keys, /Arrow/);
    assert.match(between("function composerEmojiPicker(", "\n}\n"), /close: closeEmojiPanel,/);
    const close = between("function closeEmojiPanel(", "\n}\n");
    assert.match(close, /const active = document\.activeElement;/);
    assert.match(close, /focusMessageInput\(panel\.contains\(active\) \? null : active\);/);
  });
});
