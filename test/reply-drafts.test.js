// A reply in progress stays with its room's draft. Going to another room and
// back kept the words and dropped what they replied to.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_REPLY_DRAFTS, readReplyDrafts, setReplyDraft } from "../lib/reply-drafts.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

const ROOM_A = "ab".repeat(32);
const ROOM_B = "cd".repeat(32);
const ID_1 = "a8d69a45df7c74c2a1e14715ad4cae57";
const ID_2 = "0f9f2b7ffa827b3cb87743aa64fc42c5";

describe("reply drafts", () => {
  it("keep one reply per room, newest first, and clear one with no id", () => {
    let drafts = setReplyDraft({}, ROOM_A, ID_1);
    drafts = setReplyDraft(drafts, ROOM_B, ID_2);
    assert.deepEqual(drafts, { [ROOM_B]: ID_2, [ROOM_A]: ID_1 });
    assert.deepEqual(Object.keys(setReplyDraft(drafts, ROOM_A, ID_2)), [ROOM_A, ROOM_B]);
    assert.deepEqual(setReplyDraft(drafts, ROOM_B, ""), { [ROOM_A]: ID_1 });
    assert.deepEqual(setReplyDraft(drafts, "not a room", ID_1), drafts);
    assert.deepEqual(readReplyDrafts(JSON.stringify(drafts)), drafts);
  });

  it("store an id only, and read back nothing else", () => {
    assert.deepEqual(setReplyDraft({}, ROOM_A, "has spaces and <b>"), {});
    assert.deepEqual(setReplyDraft({}, ROOM_A, "x".repeat(65)), {});
    assert.deepEqual(readReplyDrafts(JSON.stringify({ [ROOM_A]: { id: ID_1, text: "words" }, [ROOM_B]: ID_2, nope: ID_1 })), { [ROOM_B]: ID_2 });
    assert.deepEqual(readReplyDrafts("not json"), {});
    assert.deepEqual(readReplyDrafts(JSON.stringify([ID_1])), {});
    assert.deepEqual(readReplyDrafts(null), {});
    assert.deepEqual(readReplyDrafts("x".repeat(64 * 1024 + 1)), {});
  });

  it("are bounded in number", () => {
    let drafts = {};
    for (let i = 0; i < MAX_REPLY_DRAFTS + 5; i++) drafts = setReplyDraft(drafts, i.toString(16).padStart(64, "0"), `id${i}`);
    assert.equal(Object.keys(drafts).length, MAX_REPLY_DRAFTS);
    assert.equal(drafts[(MAX_REPLY_DRAFTS + 4).toString(16).padStart(64, "0")], `id${MAX_REPLY_DRAFTS + 4}`);
  });
});

describe("a reply in progress", () => {
  it("is kept by room and shown again when its room opens", () => {
    assert.doesNotMatch(app, /let replyTarget\b/);
    assert.match(app, /const replyTargets = new Map\(\);/);
    const open = between("async function openRoom(", "\n}\n");
    assert.match(open, /showReplyBar\(replyTargets\.get\(roomKey\) \|\| null\);/);
    assert.doesNotMatch(open, /replyTarget = null|reply-bar"\)\.style\.display = "none"/);
    // After a reload, from the id, once the chat's messages are there.
    assert.match(open, /renderMessages\(roomKey, true, lastReadTs\);\s*restoreStoredReply\(roomKey\);/);
    const restore = between("function restoreStoredReply(", "\n}\n");
    assert.match(restore, /m\.id === id && m\.type !== "system"/);
  });

  it("is set for the open room and cleared when cancelled", () => {
    assert.match(between("function setReply(", "\n}\n"), /setReplyTarget\(S\.activeRoom, replyTargetFor\(msg\)\);/);
    const set = between("function setReplyTarget(", "\n}\n");
    assert.match(set, /storeReplyId\(roomKey, target\?\.id \|\| ""\);/);
    assert.match(set, /if \(roomKey === S\.activeRoom\) showReplyBar\(target\);/);
    assert.match(app, /\$\("reply-cancel"\)\?\.addEventListener\("click", \(\) => \{\s*setReplyTarget\(S\.activeRoom, null\);[^}]*\$\("message-input"\)\?\.focus\(\);/);
  });

  it("goes out with the message from its own room, and comes back if it was not sent", () => {
    const send = between('$("message-form")?.addEventListener("submit"', "\n});\n");
    assert.match(send, /const reply = replyTargets\.get\(roomKey\) \|\| null;\s*if \(reply\) \{ body\.replyTo = reply; setReplyTarget\(roomKey, null\); \}/);
    assert.equal(send.match(/saveDraft\(roomKey, savedMsg\);\s*keepReply\(\);/g)?.length, 1);
    assert.match(send, /if \(reply && !replyTargets\.has\(roomKey\)\) setReplyTarget\(roomKey, reply\);/);
  });

  it("moves with the draft when a room moves to a new key", () => {
    const moved = between("function followMovedRooms(", "\n}\n");
    assert.match(moved, /storeReplyId\(to, replyId\);\s*storeReplyId\(from, ""\);/);
  });
});
