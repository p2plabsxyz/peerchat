// A reaction is one emoji, as PeerSky Mobile takes it too: the quick ones, or
// any other from the picker after them. Anything else is dropped, sent or
// received.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { MAX_REACTION_LENGTH, isReactionEmoji, isReactionValue } from "../lib/reaction-emoji.js";
import { EMOJI_GROUPS, findEmoji, groupEmoji } from "../lib/emoji-groups.js";

const keywords = JSON.parse(readFileSync(new URL("../lib/emojilib-emoji-en-US.json", import.meta.url), "utf8"));
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const p2p = readFileSync(new URL("../p2p.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const between = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start) + start.length));

describe("a reaction", () => {
  it("is one emoji, however many code points it takes", () => {
    const one = [
      "👍", "❤️", "👍🏽", "🫶🏽", "🏳️‍🌈", "👨‍👩‍👧‍👦", "🇮🇳", "1️⃣", "#️⃣", "©️", "⛓️‍💥",
      "🧑🏿‍🦯‍➡️", "🏴󠁧󠁢󠁥󠁮󠁧󠁿", "👩🏻‍❤️‍💋‍👨🏼",
    ];
    for (const emoji of one) assert.equal(isReactionEmoji(emoji), true, emoji);
  });

  it("is nothing else", () => {
    const not = [
      "", "a", "1", "lol", "<b>", "👍👍", "❤", "🇦", "\u200d", "👍\u200d", "👍\ufe0f", " 👍", "👍 ",
      "👍".repeat(100_000), null, undefined, 5, {}, ["👍"],
    ];
    for (const value of not) assert.equal(isReactionEmoji(value), false, JSON.stringify(value)?.slice(0, 20));
  });

  it("fits in 32 UTF-16 units, as the phone checks it", () => {
    assert.equal(MAX_REACTION_LENGTH, 32);
    assert.ok(Object.keys(keywords).every((emoji) => emoji.length <= MAX_REACTION_LENGTH));
  });

  it("may be nothing, which takes one back", () => {
    assert.equal(isReactionValue(""), true);
    assert.equal(isReactionValue("🔥"), true);
    for (const value of [null, undefined, "lol", 0]) assert.equal(isReactionValue(value), false);
  });

  it("is checked where it is sent, where it comes in, and in the history", () => {
    const react = between(p2p, 'if (action === "react") {', 'if (action === "send") {');
    assert.match(react, /const emoji = body\.emoji \?\? "";\s+if \(!isReactionValue\(emoji\)\) return respond\(400,/);
    const receive = between(p2p, "async function receiveReaction(", "\n}\n");
    assert.match(receive, /if \(!header\.msgId \|\| !isReactionValue\(header\.emoji\)\) return;/);
    assert.match(receive, /emoji: header\.emoji, sender: authorId,/);
    assert.match(p2p, /if \(msg\.type === "reaction" && !isReactionValue\(msg\.emoji\)\) continue;/);
  });
});

describe("the emoji picker", () => {
  const groups = groupEmoji(keywords);
  const groupOf = (emoji) => groups.find((group) => group.emoji.includes(emoji))?.name;

  // Its newest emoji are Unicode 16, which PeerSky's Electron knows. A Node
  // with an older ICU drops them, as an older build does.
  const unicode16 = Number(process.versions.unicode) >= 16;
  it("offers only emoji that can be sent as a reaction", { skip: !unicode16 && "this Node knows an older Unicode" }, () => {
    assert.deepEqual(Object.keys(keywords).filter((emoji) => !isReactionEmoji(emoji)), []);
  });

  it("puts each emoji in one group, the groups in order", () => {
    assert.deepEqual(groups.map((group) => group.name), EMOJI_GROUPS.map((group) => group.name));
    const all = groups.flatMap((group) => group.emoji);
    assert.equal(all.length, Object.keys(keywords).length);
    assert.equal(new Set(all).size, all.length);
    const expected = {
      "😀": "Smileys & emotion", "❤️": "Smileys & emotion", "🫠": "Smileys & emotion", "🙂‍↔️": "Smileys & emotion",
      "👋": "People & body", "🫶": "People & body",
      "🐶": "Animals & nature", "🐦‍🔥": "Animals & nature",
      "🍕": "Food & drink", "🍋‍🟩": "Food & drink",
      "✈️": "Travel & places", "⚽": "Activities", "🪬": "Activities",
      "💡": "Objects", "🫧": "Objects", "🛜": "Symbols",
      "🇮🇳": "Flags", "🏳️‍⚧️": "Flags",
    };
    for (const [emoji, name] of Object.entries(expected)) assert.equal(groupOf(emoji), name, emoji);
  });

  it("names each newer emoji once, and only ones the list has", () => {
    const newer = EMOJI_GROUPS.flatMap((group) => group.newer.split(" "));
    assert.equal(new Set(newer).size, newer.length);
    for (const emoji of newer) assert.ok(emoji in keywords, emoji);
    for (const group of EMOJI_GROUPS) assert.ok(group.first in keywords, group.first);
  });

  it("finds emoji by their words, in any case", () => {
    assert.deepEqual(findEmoji(keywords, "pizza"), ["🍕"]);
    assert.deepEqual(findEmoji(keywords, "  PIZZA "), ["🍕"]);
    assert.ok(findEmoji(keywords, "heart").includes("❤️"));
    assert.equal(findEmoji(keywords, "").length, Object.keys(keywords).length);
    assert.deepEqual(findEmoji(keywords, "zzqqxx"), []);
    // An emoji named so comes first, where Enter picks it.
    assert.equal(findEmoji(keywords, "rocket")[0], "🚀");
    assert.ok(findEmoji(keywords, "rocket").includes("🧑‍🚀"));
    assert.equal(findEmoji(keywords, "red heart")[0], "❤️");
  });

  it("loads its words from PeerChat itself, so it works offline", () => {
    const picker = readFileSync(new URL("../lib/emoji-picker.js", import.meta.url), "utf8");
    assert.match(picker, /fetch\(new URL\("\.\/emojilib-emoji-en-US\.json", import\.meta\.url\)\)/);
    assert.doesNotMatch(picker, /https?:/);
  });
});

describe("the reaction bar", () => {
  it("ends with a button for any other emoji", () => {
    const bar = between(app, "function showReactPicker(", "\n}\n");
    assert.match(bar, /more\.className = "react-picker-btn react-picker-more";/);
    assert.match(bar, /more\.setAttribute\("aria-label", "More reactions"\);/);
    assert.match(bar, /void showReactEmojiPicker\(picker\.getBoundingClientRect\(\), roomKey, msgId\);/);
    assert.ok(bar.indexOf("for (const em of REACT_EMOJIS)") < bar.indexOf("picker.appendChild(more);"));
  });

  it("sends what is picked there as the reaction", () => {
    const full = between(app, "async function showReactEmojiPicker(", "\n}\n");
    assert.match(full, /pick: \(emoji, byKeyboard\) => \{\s+rememberEmoji\(emoji\);\s+closeReactPicker\(\);\s+sendReaction\(roomKey, msgId, emoji\);/);
    assert.match(full, /popup\.setAttribute\("role", "dialog"\);/);
    assert.match(css, /\.react-emoji-picker \{ position: fixed; z-index: 600; \}/);
  });
});
