// A direct message is two people, either of whom can block the other, so the
// group filters stay out of it: threats, the word list and adult domain links
// all pass. Groups keep the filters their creator left on. The spam limit
// holds in both.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import SecretStream from "@hyperswarm/secret-stream";

import { deriveTopic, encryptMsg, handleChatRequest, initChat } from "../p2p.js";
import { attachChatTransport } from "../transport.js";
import { encodeMessagePayload } from "../lib/link-preview.js";
import { makeRotatingRoomKey, newKeyChain } from "../lib/key-chain.js";
import {
  MAX_MSGS_PER_WINDOW,
  checkContent,
  checkMessage,
  resetAll,
  setAdultDomains,
  setBadWords,
} from "../moderation.js";
import { securePair, topicsFrame, wireRoom } from "./helpers.mjs";

const GROUP = "d1".repeat(32);
const DM = "d2".repeat(32);
// A group whose creator turned the adult link check off.
const OPEN = "d3".repeat(32);
// A group whose creator turned every filter off.
const FREE = "d4".repeat(32);
// A group whose keys rotate, which keeps a file's name inside the sealed body.
const SEALED = makeRotatingRoomKey();
const CAROL = SecretStream.keyPair(Buffer.alloc(32, 9));
const full = (keyPair) => keyPair.publicKey.toString("hex");
const short = (keyPair) => full(keyPair).slice(0, 8);

const TEXT = "kys, you ass. see pornhub.com";
const CHILD_TEXT = "14 yo nude";
const FILTERS_OFF = { abuseFilter: false, nsfwFilter: false, spamRateLimit: 10, adultDomainFilter: false };
const DIRECT = { abuseFilter: true, nsfwFilter: true, spamRateLimit: 10, directMessage: true };

describe("filters in a direct message", () => {
  before(() => {
    resetAll();
    setBadWords(new Set(["ass"]));
    setAdultDomains(new Set(["pornhub.com"]));
  });

  it("let threats, the word list and adult domain links through", () => {
    assert.deepEqual(checkContent(TEXT, DIRECT), { flagged: false, reason: "" });
    assert.equal(checkContent("you ass", DIRECT).flagged, false);
    assert.equal(checkContent("pornhub.com", DIRECT).flagged, false);
    assert.equal(checkMessage("0a0a0a0a", DM, TEXT, 1000, { roomModeration: DIRECT }).allowed, true);
  });

  it("stay on in a group", () => {
    assert.equal(checkContent("kys", null).flagged, true);
    assert.equal(checkContent("you ass", null).flagged, true);
    assert.equal(checkContent("see pornhub.com", null).flagged, true);
    // Turning the other two off leaves the adult domain list on.
    assert.equal(checkContent("see pornhub.com", { abuseFilter: false, nsfwFilter: false }).flagged, true);
    assert.equal(checkContent("see pornhub.com", { adultDomainFilter: true }).flagged, true);
  });

  it("let adult domain links through in a group whose creator turned that check off, and nothing else", () => {
    const open = { abuseFilter: true, nsfwFilter: true, spamRateLimit: 10, adultDomainFilter: false };
    assert.equal(checkContent("see pornhub.com", open).flagged, false);
    assert.equal(checkContent("kys", open).flagged, true);
    assert.equal(checkContent("you ass", open).flagged, true);
  });

  it("leave child safety out of a direct message, and keep it in every group", () => {
    assert.deepEqual(checkContent(CHILD_TEXT, DIRECT), { flagged: false, reason: "" });
    assert.deepEqual(checkContent(CHILD_TEXT, null), { flagged: true, reason: "child safety" });
    assert.deepEqual(checkContent(CHILD_TEXT, FILTERS_OFF), { flagged: true, reason: "child safety" });
    const result = checkMessage("0c0c0c0c", FREE, CHILD_TEXT, 1500, { roomModeration: FILTERS_OFF });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "child safety");
  });

  it("still count spam", () => {
    resetAll();
    let last;
    for (let i = 0; i < MAX_MSGS_PER_WINDOW; i++) {
      last = checkMessage("0b0b0b0b", DM, "hello", 2000 + i, { roomModeration: DIRECT });
    }
    assert.equal(last.allowed, false);
    assert.match(last.reason, /spam/);
  });
});

const swarm = new EventEmitter();
swarm.flush = async () => {};
const feeds = new Map();
function fakeFeed() {
  const feed = new EventEmitter();
  const entries = [];
  Object.defineProperty(feed, "length", { get: () => entries.length });
  feed.ready = async () => {};
  feed.get = async (index) => structuredClone(entries[index]);
  feed.append = async (entry) => { entries.push(structuredClone(entry)); feed.emit("append"); };
  return feed;
}
const sdk = {
  publicKey: Buffer.alloc(32, 7),
  corestore: {
    get({ name }) {
      if (!feeds.has(name)) feeds.set(name, fakeFeed());
      return feeds.get(name);
    },
  },
  join() {},
  swarm,
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(action, method, body, roomKey) {
  const qs = `hyper://chat?action=${action}${roomKey ? `&roomKey=${roomKey}` : ""}`;
  const res = await handleChatRequest({ url: qs, method, json: async () => body ?? {} }, sdk);
  return JSON.parse(await res.text());
}
const history = async (roomKey) => (await call("get-history", "GET", null, roomKey)).messages || [];

function room(roomKey, name, extra = {}) {
  return {
    roomKey, name, isHost: true, bio: "", link: "", avatar: null,
    createdAt: Date.now(), createdBy: "07070707", createdByName: "ada",
    isPinned: false, isMuted: false, unreadCount: 0, unreadMentions: 0,
    lastMessage: null, members: {}, ...extra,
  };
}

describe("a message with a threat, a slur and an adult link, from a peer", () => {
  let dir;
  let carol;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "peerchat-dm-filters-"));
    writeFileSync(path.join(dir, "chat.json"), JSON.stringify({
      v: 1, profile: { username: "ada", bio: "", at: 1000 }, peerProfiles: {}, pendingDMs: {},
      rooms: {
        [GROUP]: room(GROUP, "Launch crew"),
        [DM]: room(DM, "carol", { isHost: false, isDM: true, dmWith: short(CAROL), dmWithKey: full(CAROL), pendingAcceptance: false }),
        [SEALED]: room(SEALED, "Night shift", { chain: newKeyChain() }),
        [OPEN]: room(OPEN, "Open mic", { moderation: { abuseFilter: true, nsfwFilter: true, spamRateLimit: 10, adultDomainFilter: false } }),
        [FREE]: room(FREE, "Anything goes", { moderation: FILTERS_OFF }),
      },
    }));
    initChat(sdk, { storagePath: path.join(dir, "chat.json") });
    await sleep(200);
    // The real lists load from disk; these keep the test to two words.
    setBadWords(new Set(["ass"]));
    setAdultDomains(new Set(["pornhub.com"]));
    resetAll();

    const pair = await securePair({ clientKeyPair: CAROL });
    carol = { pair, frames: [], transport: null };
    swarm.emit("connection", pair.serverStream, { topics: [deriveTopic(GROUP), deriveTopic(DM), deriveTopic(SEALED), deriveTopic(OPEN), deriveTopic(FREE)] });
    let buffer = "";
    await new Promise((opened) => {
      carol.transport = attachChatTransport(pair.clientStream, (raw) => {
        buffer += raw.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) if (line) try { carol.frames.push(JSON.parse(line)); } catch {}
      }, { onopen: opened });
    });
    carol.send = (frame) => carol.transport.send(typeof frame === "string" ? frame : JSON.stringify(frame) + "\n");
    for (let i = 0; i < 100 && !carol.frames.some((f) => f.type === "topics"); i++) await sleep(50);
    carol.send(topicsFrame(pair.clientStream, [GROUP, DM, SEALED, OPEN, FREE]));
    for (let i = 0; i < 100 && carol.frames.filter((f) => f.type === "room-meta").length < 2; i++) await sleep(50);
    carol.send({ type: "join", room: wireRoom(GROUP), peerId: short(CAROL), username: "carol", ts: Date.now() });
    carol.send({ type: "join", room: wireRoom(OPEN), peerId: short(CAROL), username: "carol", ts: Date.now() });
    carol.send({ type: "join", room: wireRoom(FREE), peerId: short(CAROL), username: "carol", ts: Date.now() });
    await sleep(200);
  });

  after(async () => {
    try { carol?.transport?.close(); } catch {}
    await carol?.pair.close().catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("lands in a direct message", async () => {
    const id = randomBytes(16).toString("hex");
    carol.send({ room: wireRoom(DM), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg(TEXT, DM) });
    let found;
    for (let i = 0; i < 60 && !found; i++) {
      found = (await history(DM)).find((m) => m.id === id);
      if (!found) await sleep(50);
    }
    assert.ok(found, "the message is in the conversation");
    assert.equal(found.message ?? found.text, TEXT);
  });

  it("is held back in a group, with a notice in its place", async () => {
    const id = randomBytes(16).toString("hex");
    carol.send({ room: wireRoom(GROUP), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg(TEXT, GROUP) });
    let notice;
    for (let i = 0; i < 60 && !notice; i++) {
      notice = (await history(GROUP)).find((m) => m.type === "system" && m.moderationNotice);
      if (!notice) await sleep(50);
    }
    assert.ok(notice, "a moderation notice");
    assert.equal((await history(GROUP)).some((m) => m.id === id), false);
  });

  // The sender's device let it go because the room allows it, so this one takes
  // it too, though it would refuse that link in a room of its own.
  it("lands in a group whose creator turned adult links off, but a threat there does not", async () => {
    const link = randomBytes(16).toString("hex");
    carol.send({ room: wireRoom(OPEN), id: link, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg("see pornhub.com", OPEN) });
    let found;
    for (let i = 0; i < 60 && !found; i++) {
      found = (await history(OPEN)).find((m) => m.id === link);
      if (!found) await sleep(50);
    }
    assert.ok(found, "the link is in the room");
    assert.equal(found.message ?? found.text, "see pornhub.com");

    const threat = randomBytes(16).toString("hex");
    carol.send({ room: wireRoom(OPEN), id: threat, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg("kys", OPEN) });
    let notice;
    for (let i = 0; i < 60 && !notice; i++) {
      notice = (await history(OPEN)).find((m) => m.type === "system" && m.moderationNotice && m.id?.startsWith(`mod-${threat}`));
      if (!notice) await sleep(50);
    }
    assert.ok(notice, "a moderation notice for the threat");
  });

  // Child safety holds in every group, even one whose creator turned the other
  // filters off, and in what arrives from a build that checks nothing before it
  // sends: the words are not kept, and a notice says the message was filtered.
  describe("child sexual exploitation from a peer", () => {
    const noticeFor = async (roomKey, id) => {
      for (let i = 0; i < 60; i++) {
        const notice = (await history(roomKey)).find((m) => m.type === "system" && m.moderationNotice && m.id?.startsWith(`mod-${id}`));
        if (notice) return notice;
        await sleep(50);
      }
      return null;
    };

    it("is held back in a group with every filter off, with a notice that says why", async () => {
      const id = randomBytes(16).toString("hex");
      carol.send({ room: wireRoom(FREE), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg(CHILD_TEXT, FREE) });
      const notice = await noticeFor(FREE, id);
      assert.ok(notice, "a moderation notice");
      assert.match(notice.message ?? notice.text, /carol: message filtered \(child safety\)/);
      const shown = await history(FREE);
      assert.equal(shown.some((m) => m.id === id), false);
      assert.equal(shown.some((m) => String(m.message ?? m.text ?? "").includes(CHILD_TEXT)), false);
    });

    it("is held back from somebody's history too", async () => {
      const id = randomBytes(16).toString("hex");
      carol.send({ type: "sync", room: wireRoom(FREE), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg(CHILD_TEXT, FREE) });
      assert.ok(await noticeFor(FREE, id), "a moderation notice");
      assert.equal((await history(FREE)).some((m) => m.id === id), false);
    });

    it("cannot be sent to a group, and lands in a direct message", async () => {
      const sent = await call("send", "POST", { message: CHILD_TEXT }, FREE);
      assert.equal(sent.error, "Message blocked: child safety");
      const id = randomBytes(16).toString("hex");
      carol.send({ room: wireRoom(DM), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...encryptMsg(CHILD_TEXT, DM) });
      let found;
      for (let i = 0; i < 60 && !found; i++) {
        found = (await history(DM)).find((m) => m.id === id);
        if (!found) await sleep(50);
      }
      assert.equal(found?.message ?? found?.text, CHILD_TEXT);
    });
  });

  // A file's name shows in the chat list and in search as well as on the file, so
  // in a group it goes through the filters the words do. A direct message skips
  // them for the name as for the words.
  describe("a file whose name the filters catch, from a peer", () => {
    const NAME = "you ass.png";
    const noticeFor = async (roomKey, id) => {
      for (let i = 0; i < 60; i++) {
        const notice = (await history(roomKey)).find((m) => m.type === "system" && m.moderationNotice && m.id?.startsWith(`mod-${id}`));
        if (notice) return notice;
        await sleep(50);
      }
      return null;
    };
    const fileFrame = (roomKey, id, fields = {}) => ({
      room: wireRoom(roomKey), id, sender: short(CAROL), sn: "carol", ts: Date.now(), ...fields,
    });

    before(() => setBadWords(new Set(["ass"])));

    it("is held back in a group, as words the filters catch would be", async () => {
      const id = randomBytes(16).toString("hex");
      carol.send(fileFrame(GROUP, id, { fileName: NAME, fileSize: 10, ...encryptMsg("hyper://files/one", GROUP) }));
      assert.ok(await noticeFor(GROUP, id), "a moderation notice");
      assert.equal((await history(GROUP)).some((m) => m.id === id), false);
    });

    it("is held back in a group when the name is sealed inside the message", async () => {
      const id = randomBytes(16).toString("hex");
      const payload = encodeMessagePayload("hyper://files/two", null, "", { fileName: NAME, fileSize: 10 });
      carol.send(fileFrame(SEALED, id, encryptMsg(payload, SEALED)));
      assert.ok(await noticeFor(SEALED, id), "a moderation notice");
      assert.equal((await history(SEALED)).some((m) => m.id === id), false);
    });

    it("is held back from somebody's history in a group too", async () => {
      const id = randomBytes(16).toString("hex");
      carol.send({ type: "sync", ...fileFrame(GROUP, id, { fileName: NAME, fileSize: 10, ...encryptMsg("hyper://files/three", GROUP) }) });
      assert.ok(await noticeFor(GROUP, id), "a moderation notice");
      assert.equal((await history(GROUP)).some((m) => m.id === id), false);
    });

    it("lands in a direct message, name and all", async () => {
      const id = randomBytes(16).toString("hex");
      carol.send(fileFrame(DM, id, { fileName: NAME, fileSize: 10, ...encryptMsg("hyper://files/four", DM) }));
      let found;
      for (let i = 0; i < 60 && !found; i++) {
        found = (await history(DM)).find((m) => m.id === id);
        if (!found) await sleep(50);
      }
      assert.ok(found, "the file is in the conversation");
      assert.equal(found.fileName, NAME);
    });
  });
});
