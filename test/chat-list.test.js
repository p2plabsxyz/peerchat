// The chat list on a computer: as wide as it was before 1.1.1, with a bar
// beside it to make it wider or narrower, New Room and Join Room under your
// name, a row pointed at turning bold instead of filling, and your own
// picture and name opening your profile.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  BIG_STEP,
  MAX_WIDTH,
  MIN_WIDTH,
  STEP,
  STORAGE_KEY,
  clampWidth,
  defaultWidth,
  maxWidth,
  readWidth,
  saveWidth,
  widthForKey,
} from "../lib/chat-list-width.js";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const css = await read("../styles.css");
const html = await read("../index.html");
const app = await read("../app.js");

const rule = (selector) => {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `${selector} has a rule`);
  return css.slice(at, css.indexOf("}", at));
};

function memoryStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    map,
  };
}

describe("chat list width", () => {
  it("starts as wide as before: a third of the window, 200px to 360px", () => {
    assert.equal(defaultWidth(1600), 360);
    assert.equal(defaultWidth(1000), 340);
    assert.equal(defaultWidth(500), 200);
    assert.equal(defaultWidth(0), 200);
    assert.equal(defaultWidth(NaN), 200);
    // styles.css says the same, and the width the bar sets on the list
    // comes before it.
    assert.match(css, /:root \{[^}]*--chat-list-width: clamp\(200px, 34vw, 360px\);/);
    assert.match(rule("#sidebar"), /width: var\(--chat-list-width\);/);
  });

  it("stays between its narrowest and half the window", () => {
    assert.equal(clampWidth(100, 1400), MIN_WIDTH);
    assert.equal(clampWidth(300.4, 1400), 300);
    assert.equal(clampWidth(900, 1400), MAX_WIDTH);
    assert.equal(clampWidth(900, 800), 400);
    assert.equal(maxWidth(800), 400);
    assert.equal(maxWidth(2400), MAX_WIDTH);
    // Never narrower than its narrowest, however small the window.
    assert.equal(maxWidth(300), MIN_WIDTH);
    assert.equal(clampWidth(500, 300), MIN_WIDTH);
    // Nothing to go on: the width it starts with.
    assert.equal(clampWidth(NaN, 1400), 360);
    assert.equal(clampWidth(undefined, 1000), 340);
    assert.match(rule("#sidebar"), new RegExp(`min-width: ${MIN_WIDTH}px; max-width: min\\(${MAX_WIDTH}px, 50vw\\);`));
  });

  it("is kept on this computer, and only a width the bar could set is read back", () => {
    const storage = memoryStorage();
    assert.equal(readWidth(storage), null);
    saveWidth(storage, 412.6);
    assert.equal(storage.map.get(STORAGE_KEY), "413");
    assert.equal(readWidth(storage), 413);
    saveWidth(storage, null);
    assert.equal(storage.map.has(STORAGE_KEY), false);
    for (const bad of ["", "abc", "12px", "-300", "300.5", "1e3", "99999", String(MIN_WIDTH - 1), String(MAX_WIDTH + 1)]) {
      assert.equal(readWidth(memoryStorage({ [STORAGE_KEY]: bad })), null, bad);
    }
    assert.equal(readWidth(memoryStorage({ [STORAGE_KEY]: String(MIN_WIDTH) })), MIN_WIDTH);
    assert.equal(readWidth(memoryStorage({ [STORAGE_KEY]: String(MAX_WIDTH) })), MAX_WIDTH);
  });

  it("gets by when storage refuses or is missing", () => {
    const refusing = {
      getItem() { throw new Error("denied"); },
      setItem() { throw new Error("denied"); },
      removeItem() { throw new Error("denied"); },
    };
    assert.equal(readWidth(refusing), null);
    assert.doesNotThrow(() => saveWidth(refusing, 300));
    assert.doesNotThrow(() => saveWidth(refusing, null));
    assert.equal(readWidth(undefined), null);
    assert.doesNotThrow(() => saveWidth(undefined, 300));
  });

  it("moves with the arrow keys, and Home, End and Enter", () => {
    assert.equal(widthForKey("ArrowRight", 300, 1400), 300 + STEP);
    assert.equal(widthForKey("ArrowLeft", 300, 1400), 300 - STEP);
    assert.equal(widthForKey("ArrowRight", 300, 1400, { shift: true }), 300 + BIG_STEP);
    assert.equal(widthForKey("ArrowLeft", MIN_WIDTH, 1400), MIN_WIDTH);
    assert.equal(widthForKey("ArrowRight", MAX_WIDTH, 1400), MAX_WIDTH);
    assert.equal(widthForKey("Home", 400, 1400), MIN_WIDTH);
    assert.equal(widthForKey("End", 300, 1400), MAX_WIDTH);
    assert.equal(widthForKey("End", 300, 900), 450);
    assert.equal(widthForKey("Enter", 300, 1400), null);
    for (const key of ["a", "Tab", "Escape", "ArrowUp", " "]) assert.equal(widthForKey(key, 300, 1400), undefined, key);
  });
});

describe("the bar beside the chats", () => {
  it("is a separator a screen reader can name and move", () => {
    const tag = html.match(/<div id="chat-list-resizer"[^>]*>/s)?.[0];
    assert.ok(tag, "the bar is on the page");
    for (const attr of ['role="separator"', 'tabindex="0"', 'aria-orientation="vertical"', 'aria-controls="sidebar"',
      'aria-label="Chat list width"', `aria-valuemin="${MIN_WIDTH}"`, `aria-valuemax="${MAX_WIDTH}"`, "aria-valuenow=", "title=\"Drag to resize."]) {
      assert.ok(tag.includes(attr), attr);
    }
    // Between the chats and the conversation.
    assert.ok(html.indexOf("</aside>") < html.indexOf('id="chat-list-resizer"'));
    assert.ok(html.indexOf('id="chat-list-resizer"') < html.indexOf('<section id="chat-panel"'));
  });

  it("is wired to drag, keys, a double click and the kept width", () => {
    const code = app.slice(app.indexOf("const chatListBar = "), app.indexOf("\ninit();"));
    for (const event of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture", "dblclick", "keydown"]) {
      assert.match(code, new RegExp(`chatListBar\\.addEventListener\\("${event}"`), event);
    }
    assert.match(code, /setPointerCapture\(e\.pointerId\)/);
    assert.match(code, /readWidth\(localStorage\)/);
    assert.match(code, /saveWidth\(localStorage, null\)/);
    assert.match(code, /widthForKey\(e\.key, listWidth\(\), pageWidth\(\), \{ shift: e\.shiftKey \}\)/);
    // Only a drag that moved is kept: a click or a double click is not one.
    assert.match(code, /if \(moved\) saveWidth\(localStorage, listWidth\(\)\);/);
    // The width is set on the chats alone, never on the page.
    assert.match(code, /chatList\.style\.setProperty\("--chat-list-width", /);
    assert.doesNotMatch(code, /document\.documentElement\.style/);
  });

  it("shows a line while pointed at, held or focused, and is gone on a narrow window", () => {
    assert.match(css, /#chat-list-resizer:hover::after,\s+#chat-list-resizer:focus-visible::after,\s+\.resizing-chat-list #chat-list-resizer::after \{ background: var\(--accent\);/);
    assert.match(rule("#chat-list-resizer"), /cursor: col-resize; touch-action: none;/);
    assert.match(css, /\.resizing-chat-list \* \{ cursor: col-resize !important; user-select: none; \}/);
    const narrow = css.slice(css.indexOf("@media (max-width: 700px) {"));
    assert.match(narrow, /#chat-list-resizer \{ display: none; \}/);
    // A width kept from a wide window never squeezes the chats shown over a
    // narrow one.
    assert.match(narrow, /#app\.chats-open #sidebar \{[^}]*max-width: none;/);
    assert.match(narrow, /#app:has\(#chat-empty:not\(\[style\*="none"\]\)\) #sidebar \{ display: flex; width: 100%; max-width: none; \}/);
  });
});

describe("the top of the chat list", () => {
  it("has your name, then Find people and Settings, then New Room and Join Room", () => {
    const header = html.slice(html.indexOf('<div id="sidebar-header">'), html.indexOf('<div id="sidebar-body">'));
    const order = ['id="sidebar-profile"', 'id="discover-btn"', 'id="settings-btn"', 'id="sidebar-actions"', 'id="create-room-btn"', 'id="join-room-btn"'];
    let last = -1;
    for (const piece of order) {
      const at = header.indexOf(piece);
      assert.ok(at > last, `${piece} comes next`);
      last = at;
    }
    assert.match(header, /<button type="button" id="create-room-btn" class="pill-btn"><span class="icon icon-plus" aria-hidden="true"><\/span>New Room<\/button>/);
    assert.match(header, /<button type="button" id="join-room-btn" class="pill-btn"><span class="icon icon-link" aria-hidden="true"><\/span>Join Room<\/button>/);
    // Your name sits on the left, the two icon buttons on the right.
    assert.match(rule("#sidebar-profile"), /margin-right: auto;/);
    assert.match(rule(".pill-btn"), /flex: 1 1 0;/);
    assert.match(css, /\.pill-btn:hover \{ background: var\(--hover\); filter: none; \}/);
  });

  it("a row pointed at turns bold and brighter instead of filling", () => {
    assert.doesNotMatch(css, /\.room-item:hover \{[^}]*background/);
    assert.match(css, /\.room-item:hover \.room-name \{ font-weight: 700; \}/);
    assert.match(css, /\.room-item:hover \.room-preview \{ color: var\(--text\); \}/);
    // The open chat keeps its soft fill.
    assert.match(css, /\.room-item\.active \{ background: var\(--selected\); \}/);
  });

  // The options button covered the time. The time slides left now and the
  // button shows right of it, on the time's own line.
  it("a row pointed at slides its time left and shows its options beside it", () => {
    assert.doesNotMatch(css, /\.room-item:hover \.room-time \{[^}]*visibility/);
    assert.match(css, /\.room-item \.room-time \{[^}]*transition: padding-right 0\.16s ease;/);
    assert.match(css, /\.room-item:hover \.room-time \{ padding-right: 18px; \}/);
    // As wide as the room the time makes, at the row's right edge.
    assert.match(css, /\.room-item \.room-dots \{[^}]*right: 6px;[^}]*width: 18px;/);
    // Hidden, it is out of reach and out of the tab order, as before.
    assert.match(css, /\.room-item \.room-dots \{[^}]*opacity: 0; visibility: hidden;/);
    assert.match(css, /\.room-item:hover \.room-dots \{ opacity: 1; visibility: visible; \}/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s+\.room-item \.room-time, \.room-item \.room-dots \{ transition: none; \}/);
  });

  it("the conversation runs in from the sides by 1rem, not a narrow column", () => {
    assert.match(css, /--chat-column: 1400px;/);
    assert.match(css, /#messages, #message-form, \.select-bar, \.chat-message-search-panel \{\s+padding-inline: max\(1rem, calc\(\(100% - var\(--chat-column\)\) \/ 2\)\);/);
  });
});

describe("your own profile", () => {
  it("opens from your picture and name", () => {
    assert.match(html, /<button type="button" id="sidebar-profile" title="Your profile" aria-label="Your profile" aria-haspopup="dialog">/);
    assert.match(app, /\$\("sidebar-profile"\)\?\.addEventListener\("click", \(\) => \{\s+if \(!S\.profile\?\.id\) return;\s+showUserInfo\(S\.profile\.id, S\.profile\.displayName \|\| S\.profile\.username, \{ roomKey: null \}\);/);
  });

  it("is drawn in one place, wherever your name changes", () => {
    assert.equal((app.match(/\$\("sidebar-username"\)\.textContent = /g) || []).length, 1);
    assert.equal((app.match(/\$\("sidebar-avatar"\)\.src = /g) || []).length, 1);
    // On opening, when a linked device renames you, and when you save.
    assert.equal((app.match(/renderOwnProfile\(\);/g) || []).length, 3);
    assert.match(app, /setAttribute\("aria-label", name \? `Your profile, \$\{name\}` : "Your profile"\)/);
  });

  it("shows what you saved, with Edit profile instead of Message, block or report", () => {
    const show = app.slice(app.indexOf("function showUserInfo("), app.indexOf("function isPeerBlocked("));
    assert.match(show, /const isSelf = !!senderId && senderId === S\.profile\?\.id;/);
    assert.match(show, /\(S\.profile\.displayName \|\| S\.profile\.username\)/);
    assert.match(show, /avatar\(S\.profile\.username, 64, S\.profile\.avatar\)/);
    assert.match(show, /\(isSelf \? S\.profile\.bio : peer\?\.bio\) \|\| ""/);
    assert.match(show, /editBtn\.style\.display = isSelf \? "" : "none";/);
    assert.match(show, /msgBtn\.style\.display = isSelf \? "none" : "";/);
    assert.match(show, /safety\.style\.display = isSelf \? "none" : "";/);
    // From the chat list it is not about any room, so no Joined line.
    assert.match(show, /const room = roomKey \? S\.rooms\[roomKey\] : null;/);
    assert.match(html, /<button type="button" id="ui-message-btn">Message<\/button>\s+<button type="button" id="ui-edit-btn">Edit profile<\/button>/);
  });

  it("Edit profile closes the preview and opens Settings, as the gear does", () => {
    assert.match(app, /\$\("ui-edit-btn"\)\?\.addEventListener\("click", \(\) => \{\s+closeAllModals\(\);\s+openSettings\(\);\s+\}\);/);
    assert.match(app, /\$\("settings-btn"\)\?\.addEventListener\("click", openSettings\);/);
    const open = app.slice(app.indexOf("function openSettings() {"), app.indexOf('$("settings-btn")?.addEventListener'));
    assert.match(open, /openEditor\("settings-modal"\);/);
  });
});
