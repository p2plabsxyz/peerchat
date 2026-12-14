// PeerChat looks like PeerSky's AI Chat: the same colors by the same names,
// made the same way, so the two read as one app in every theme. Every icon
// button has a name, and the message box still sends on Enter.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const css = await read("../styles.css");
const html = await read("../index.html");
const app = await read("../app.js");
const about = await read("../about.html");

// AI Chat's :root, in peersky-browser's src/pages/p2p/ai-chat/index.html.
const AI_CHAT_TOKENS = {
  "--chat-bg": "var(--browser-theme-background)",
  "--list-bg": "var(--peersky-nav-background, var(--browser-theme-background))",
  "--popup-bg": "var(--list-bg)",
  "--input-bg": "var(--peersky-background-url-input, var(--browser-theme-background))",
  "--text": "var(--browser-theme-text-color)",
  "--muted": "color-mix(in srgb, var(--text) 60%, transparent)",
  "--border": "color-mix(in srgb, var(--text) 12%, transparent)",
  "--soft": "color-mix(in srgb, var(--text) 5%, transparent)",
  "--hover": "color-mix(in srgb, var(--text) 7%, transparent)",
  "--selected": "color-mix(in srgb, var(--text) 10%, transparent)",
  "--accent": "var(--browser-theme-primary-highlight)",
  "--msg-self": "color-mix(in srgb, var(--text) 8%, transparent)",
  "--danger": "var(--settings-danger-color-hover, #c62828)",
  "--column": "800px",
  "--font": "var(--browser-theme-font-family, system-ui, -apple-system, sans-serif)",
};

const noComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "");

function blockTokens(text, selector) {
  const plain = noComments(text);
  const start = plain.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} is there`);
  const block = plain.slice(start, plain.indexOf("}", start));
  const tokens = {};
  for (const [, name, value] of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens[name] = value.trim();
  return tokens;
}

describe("the colors", () => {
  it("are AI Chat's, by the same names and made the same way", () => {
    const ours = blockTokens(css, ":root");
    for (const [name, value] of Object.entries(AI_CHAT_TOKENS)) assert.equal(ours[name], value, name);
  });

  it("are still what AI Chat has, where AI Chat is beside it", async (t) => {
    let page;
    try {
      page = await read("../../ai-chat/index.html");
    } catch {
      t.skip("AI Chat is not in this checkout");
      return;
    }
    const theirs = blockTokens(page, ":root");
    for (const [name, value] of Object.entries(AI_CHAT_TOKENS)) assert.equal(theirs[name], value, name);
  });

  it("are all ones the page or the browser's theme has", () => {
    const defined = new Set([
      ...Object.keys(blockTokens(css, ":root")),
      // Each icon names its own picture.
      "--icon",
    ]);
    const fromTheme = /^--(browser-theme|peersky|settings)-/;
    for (const [file, text] of [["styles.css", css], ["about.html", about], ["index.html", html]]) {
      for (const [, name] of noComments(text).matchAll(/var\((--[\w-]+)/g)) {
        assert.ok(defined.has(name) || fromTheme.test(name), `${file} uses ${name}, which nothing sets`);
      }
    }
  });

  it("keep popups, menus and windows solid over a see-through theme", () => {
    const seeThrough = blockTokens(css, 'html[data-theme="transparent"]');
    assert.equal(seeThrough["--popup-bg"], "#27272a");
  });
});

describe("icon buttons", () => {
  it("each have a name for screen readers and a tooltip", () => {
    const tags = [...html.matchAll(/<button\b[^>]*>/g)].map(([tag]) => tag)
      .filter((tag) => /class="[^"]*\bicon-btn\b/.test(tag) || /id="(send-btn|scroll-to-bottom)"/.test(tag));
    const ids = tags.map((tag) => tag.match(/id="([^"]+)"/)?.[1]);
    for (const id of ["discover-btn", "join-room-btn", "create-room-btn", "settings-btn", "chats-btn",
      "chat-search-btn", "reply-cancel", "attach-btn", "emoji-btn", "send-btn", "scroll-to-bottom"]) {
      assert.ok(ids.includes(id), `${id} is an icon button`);
    }
    for (const tag of tags) {
      assert.match(tag, /aria-label="[^"]+"/, tag);
      assert.match(tag, /title="[^"]+"/, tag);
    }
  });

  it("keep their names on the ones made for each chat and message", () => {
    assert.match(app, /<button type="button" class="room-dots" title="Options" aria-label="Options">/);
    const actions = app.slice(app.indexOf("const msgActions = "), app.indexOf("function scrollToMsg("));
    assert.match(actions, /b\.title = label;\s+b\.setAttribute\("aria-label", label\);/);
    for (const label of ["React", "Reply", "More"]) assert.match(actions, new RegExp(`add\\("${label}", `));
    // Words and icons of its own, nothing from the message.
    assert.doesNotMatch(actions, /innerHTML/);
    // One row for the chat, moved to the message pointed at: a long room has
    // no buttons of its own for each message.
    assert.match(actions, /\$\("messages"\)\?\.addEventListener\("mouseover", /);
    assert.match(actions, /el\.querySelector\(":scope > \.msg-bubble"\)\?\.appendChild\(msgActions\);/);
    const message = app.slice(app.indexOf("function makeMsgEl("), app.indexOf("function scrollToMsg("));
    assert.match(message, /msgOf\.set\(el, msg\);/);
    assert.doesNotMatch(message.slice(0, message.indexOf("const msgOf = ")), /msg-action-btn|msg-react-trigger/);
    // A double click on them does not start a reply, and they stay out of the
    // way while messages are picked to forward.
    assert.match(app, /e\.target\.closest\("a, [^"]*\.msg-actions, [^"]*"\)\) return;\s+setReply\(msg\);/);
    assert.match(css, /#chat-active\.selecting \.msg-actions \{ display: none; \}/);
  });

  it("say whether what they open is open", () => {
    const reset = app.slice(app.indexOf("function resetMessageSearch("), app.indexOf("function closeMessageSearchPanel("));
    assert.match(reset, /btn\.setAttribute\("aria-expanded", "false"\);/);
    const open = app.slice(app.indexOf("function openMessageSearchPanel("), app.indexOf("function toggleMessageSearchPanel("));
    assert.match(open, /btn\.setAttribute\("aria-expanded", "true"\);/);
    assert.match(app, /function showChats\(on\) \{\s+\$\("app"\)\?\.classList\.toggle\("chats-open", on\);\s+\$\("chats-btn"\)\?\.setAttribute\("aria-expanded", String\(on\)\);/);
  });
});

describe("the message box", () => {
  const start = html.indexOf('<form id="message-form">');
  const form = html.slice(start, html.indexOf("</form>", start));

  it("is one card: a reply on top, then the words, then attach, emoji and send", () => {
    const at = ['id="composer"', 'id="reply-bar"', 'id="message-input"', 'id="composer-bar"',
      'id="attach-btn"', 'id="emoji-btn"', 'id="send-btn"'].map((part) => form.indexOf(part));
    assert.ok(at.every((index) => index > 0), "all in the form");
    assert.deepEqual([...at].sort((a, b) => a - b), at);
    assert.match(form, /<button type="submit" id="send-btn"/);
    assert.match(form, /<textarea id="message-input" rows="1" placeholder="Type a message…"/);
  });

  it("sends on Enter, and Shift+Enter starts a new line", () => {
    const keys = app.slice(app.indexOf('$("message-input")?.addEventListener("keydown"'), app.indexOf('$("message-input")?.addEventListener("blur"'));
    assert.match(keys, /if \(e\.key === "Enter" && !e\.shiftKey\) \{\s+e\.preventDefault\(\);\s+\$\("message-form"\)\?\.requestSubmit\(\);\s+\}/);
  });

  it("grows with the words as far as the field lets it", () => {
    // resizeMessageField stops at 140px; the field's own ceiling is the same.
    assert.match(app, /const maxPx = 140;/);
    assert.match(css, /#message-input \{[^}]*max-height: 8\.75rem;/);
  });
});

describe("a narrow window", () => {
  it("shows the chats behind a Chats button by the room's name, as AI Chat does", () => {
    assert.match(css, /@media \(max-width: 700px\) \{\s+#chats-btn \{ display: inline-flex; \}\s+#sidebar \{ display: none; \}/);
    // With no chat open there is nothing to cover, and the chats fill the window.
    assert.match(css, /#app:has\(#chat-empty:not\(\[style\*="none"\]\)\) #chat-panel \{ display: none; \}/);
    assert.match(html, /<div id="chats-shade"><\/div>/);
    const open = app.slice(app.indexOf("async function openRoom("), app.indexOf("\n}\n", app.indexOf("async function openRoom(")));
    assert.match(open, /\$\("chat-active"\)\.style\.display = "flex";\s+showChats\(false\);/);
  });
});
