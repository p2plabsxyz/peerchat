// In a group, a reaction to anybody else's message made the same sound and
// unread count as a message to you. Now only a reaction to one of your own
// messages does; messages themselves count as before.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { encryptMsg, handleChatRequest, initChat } from "../p2p.js";

const ROOM = "d6".repeat(32);
const BEN = "0b0b0b0b";
const ME = "05050505";
const swarm = new EventEmitter();
swarm.flush = async () => {};
function fakeFeed() {
  const feed = new EventEmitter();
  const entries = [];
  Object.defineProperty(feed, "length", { get: () => entries.length });
  feed.ready = async () => {};
  feed.get = async (index) => structuredClone(entries[index]);
  feed.append = async (entry) => { entries.push(structuredClone(entry)); feed.emit("append"); };
  return feed;
}
const feeds = new Map();
const sdk = {
  publicKey: Buffer.alloc(32, 5),
  corestore: { get: ({ name }) => feeds.get(name) || feeds.set(name, fakeFeed()).get(name) },
  join() {},
  async leave() {},
  swarm,
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(action, method = "GET", body = {}, roomKey = "") {
  const qs = `hyper://chat?action=${action}${roomKey ? `&roomKey=${roomKey}` : ""}`;
  const res = await handleChatRequest({ url: qs, method, json: async () => body }, sdk);
  return JSON.parse(await res.text());
}
const unread = async () => (await call("get-rooms")).rooms.find((room) => room.roomKey === ROOM).unreadCount;

// What the page hears, as PeerSky Desktop serves it.
async function listen() {
  const res = await handleChatRequest({ url: "hyper://chat?action=receive-all", method: "GET", json: async () => ({}) }, sdk);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const heard = [];
  let text = "";
  (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      text += typeof value === "string" ? value : decoder.decode(value, { stream: true });
      let end;
      while ((end = text.indexOf("\n\n")) >= 0) {
        const block = text.slice(0, end);
        text = text.slice(end + 2);
        if (!block.startsWith("event: message\n")) continue;
        try { heard.push(JSON.parse(block.slice(block.indexOf("data: ") + 6))); } catch {}
      }
    }
  })();
  return { heard, close: () => reader.cancel().catch(() => {}) };
}

let made = 0;
async function lands(entry) {
  await feeds.get(`chat-${ROOM}`).append({ ts: Date.now(), ...entry });
  await sleep(30);
}
const reaction = (msgId, emoji, sender = BEN) => ({ type: "reaction", id: `reaction-${++made}`, msgId, emoji, sender, sn: "Test Ben" });

describe("a reaction in a group", () => {
  let dir, page, mine, theirs;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "peerchat-reaction-unread-"));
    writeFileSync(path.join(dir, "chat.json"), JSON.stringify({
      v: 1, profile: { username: "Test Ada", bio: "", at: 1000 }, peerProfiles: {}, pendingDMs: {},
      rooms: {
        [ROOM]: {
          roomKey: ROOM, name: "Test Group", isHost: true, bio: "", link: "", avatar: null,
          createdAt: Date.now() - 60_000, createdBy: ME, createdByName: "Test Ada",
          isPinned: false, isMuted: false, unreadCount: 0, unreadMentions: 0, lastMessage: null, members: {},
          lastReadTs: 1000,
        },
      },
    }));
    initChat(sdk, { storagePath: path.join(dir, "chat.json") });
    await sleep(200);
    page = await listen();
    await call("send", "POST", { message: "my own words" }, ROOM);
    theirs = `theirs-${Date.now()}`;
    await lands({ id: theirs, sender: BEN, sn: "Test Ben", ...encryptMsg("their words", ROOM) });
    const history = (await call("get-history", "GET", {}, ROOM)).messages;
    mine = history.find((message) => message.sender === ME && !message.type).id;
  });

  after(async () => {
    await page?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("still counts a message from somebody else", async () => {
    assert.equal(await unread(), 1);
  });

  it("is not news when it is on somebody else's message", async () => {
    await lands(reaction(theirs, "👍"));
    assert.equal(await unread(), 1);
    const heard = page.heard.find((message) => message.type === "reaction" && message.msgId === theirs);
    assert.ok(heard, "the page still hears of it, to show it");
    assert.equal(heard.onOwnMessage, undefined);
  });

  it("is news when it is on your own message", async () => {
    await lands(reaction(mine, "🔥"));
    assert.equal(await unread(), 2);
    assert.equal(page.heard.find((message) => message.type === "reaction" && message.msgId === mine)?.onOwnMessage, true);
  });

  it("is not news when it is taken back, is your own, or is not one emoji", async () => {
    await lands(reaction(mine, ""));
    await lands(reaction(mine, "👏", ME));
    await lands(reaction(mine, "lol"));
    assert.equal(await unread(), 2);
  });

  it("counts the same way when a read on another of your devices leaves the rest unread", () => {
    const p2p = readFileSync(new URL("../p2p.js", import.meta.url), "utf8");
    const recount = p2p.slice(p2p.indexOf("async function unreadAfter("), p2p.indexOf("async function takeSiblingRooms("));
    assert.match(recount, /if \(entry\.type === "reaction"\) \{\s+if \(reactsToOwnMessage\(entry\)\) count \+= 1;\s+continue;/);
  });

  it("plays a sound only for a reaction to your own message", () => {
    const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
    assert.match(app, /if \(!alreadyNotified && msg\.emoji && msg\.onOwnMessage === true && !readAlready\(room, msg\)\) \{/);
  });
});
