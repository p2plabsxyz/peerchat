// One person on several devices, and the people they message. A chat begun on
// one device showed on that device alone until the others met it, messaging
// someone's other device sent them a second request, and each made a second
// chat with the same person, empty on one side. Mirrors peersky-mobile's
// test/protocol/peerchat-dm-devices.test.mjs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import SecretStream from "@hyperswarm/secret-stream";

import { deriveTopic, handleChatRequest, initChat } from "../p2p.js";
import { attachChatTransport } from "../transport.js";
import { checkDmTicket, createLink, dmTicket, normalizeTransfer } from "../lib/device-link.js";
import { mergedDirectChats } from "../lib/person-chat.js";
import { makePersonProof, personKey } from "../lib/person-proof.js";
import { securePair, topicsFrame, wireRoom } from "./helpers.mjs";

// Chats an earlier PeerChat kept apart: with Bob's desktop, with his phone,
// and the one this person's other device began with his desktop.
const WITH_DESKTOP = "b1".repeat(32);
const WITH_PHONE = "b2".repeat(32);
const SAME_DEVICE = "b3".repeat(32);
// A request his phone sent, kept beside the chat.
const KEPT_REQUEST = "b4".repeat(32);
const FROM_TABLET = "c1".repeat(32);
const OFFERED = "c2".repeat(32);
const NOT_YOURS = "c3".repeat(32);
const FROM_CAROL = "c4".repeat(32);
// Chats with Bob this device left.
const LEFT_CHAT = "c5".repeat(32);
const LEFT_OFFER = "c6".repeat(32);

const ADA = { key: "cd".repeat(32), origin: "desktop", labels: ["mobile"] };
const BOB = createLink("desktop");
const BOB_PERSON = personKey(BOB);
const BOB_DESKTOP = SecretStream.keyPair(Buffer.alloc(32, 41));
const BOB_PHONE = SecretStream.keyPair(Buffer.alloc(32, 42));
const BOB_TABLET = SecretStream.keyPair(Buffer.alloc(32, 43));
const BOB_LAPTOP = SecretStream.keyPair(Buffer.alloc(32, 45));
const BOB_WATCH = SecretStream.keyPair(Buffer.alloc(32, 46));
const CAROL = SecretStream.keyPair(Buffer.alloc(32, 44));
const full = (keyPair) => keyPair.publicKey.toString("hex");
const short = (keyPair) => full(keyPair).slice(0, 8);
const LOCAL_ID = "07070707";

describe("dm tickets and merged chats", () => {
  it("a ticket is the same bytes PeerSky Mobile makes, and names one chat", () => {
    // The same vector is in peersky-mobile's test/protocol/peerchat-dm-devices.test.mjs.
    const link = { key: "0f".repeat(32), origin: "desktop", labels: ["mobile"] };
    const ticket = dmTicket(link, "ab".repeat(32));
    assert.equal(ticket, "cba545deaf2702418db7741547a3ff4bd78e9caebd45ff7f17505b3f4f61a02a");
    assert.equal(checkDmTicket(link, "AB".repeat(32), ticket), true);
    assert.equal(checkDmTicket(link, "ac".repeat(32), ticket), false);
    assert.equal(checkDmTicket({ key: "0e".repeat(32) }, "ab".repeat(32), ticket), false);
    assert.equal(checkDmTicket(link, "ab".repeat(32), ""), false);
    assert.equal(checkDmTicket(link, "ab".repeat(32), { ticket }), false);
    assert.equal(dmTicket(null, "ab".repeat(32)), "");
    assert.equal(dmTicket(link, "not a key"), "");
  });

  it("chats with one person show as one, wherever each began", () => {
    const chat = (roomKey, ids, extra = {}) => ({ roomKey, accepted: true, active: true, ids, ...extra });
    const merged = mergedDirectChats([
      chat("c1", ["key:k1", "person:p1"]),
      chat("a1", ["key:k1"]),
      chat("b1", ["key:k2", "person:p1"], { accepted: false, asked: true }),
      chat("z9", ["key:k9", "person:p9"]),
    ]);
    assert.deepEqual(Object.fromEntries(merged), { c1: "a1", b1: "a1" });
    assert.deepEqual(Object.fromEntries(mergedDirectChats([
      chat("a1", ["key:k1"], { active: false }),
      chat("c1", ["key:k1"]),
    ])), { a1: "c1" });
    assert.deepEqual(Object.fromEntries(mergedDirectChats([
      chat("a1", ["key:k1"], { active: false }),
      chat("c1", ["key:k1"], { accepted: false, asked: true }),
    ])), { a1: "c1" });
    assert.equal(mergedDirectChats([
      chat("a1", ["key:k1"], { accepted: false }),
      chat("c1", ["key:k1"], { accepted: false }),
    ]).size, 0);
    assert.equal(mergedDirectChats([chat("a1", ["key:k1"]), chat("c1", ["key:k2"])]).size, 0);
    assert.equal(mergedDirectChats(null).size, 0);
  });

  it("a transfer keeps who a direct chat is with, and only well formed", () => {
    const dm = { roomKey: WITH_DESKTOP, name: "bob", isDM: true, dmWith: "0b0b0b0b" };
    const take = (extra) => normalizeTransfer({
      version: 1, label: "mobile", link: createLink("desktop"), profile: { username: "ada", at: 5 }, rooms: [{ ...dm, ...extra }],
    }).rooms[0];
    const kept = take({ dmWithKey: "0b0b0b0b".repeat(8), dmPerson: BOB_PERSON, partnerTicket: "cd".repeat(32) });
    assert.equal(kept.dmWithKey, "0b0b0b0b".repeat(8));
    assert.equal(kept.dmPerson, BOB_PERSON);
    assert.equal(kept.partnerTicket, "cd".repeat(32));
    const dropped = take({ dmWithKey: "0c".repeat(32), dmPerson: "bob", partnerTicket: 12 });
    assert.equal("dmWithKey" in dropped, false);
    assert.equal("dmPerson" in dropped, false);
    assert.equal("partnerTicket" in dropped, false);
  });
});

const swarm = new EventEmitter();
swarm.flush = async () => {};
const feeds = new Map();
function fakeFeed(entries = []) {
  const feed = new EventEmitter();
  Object.defineProperty(feed, "length", { get: () => entries.length });
  feed.ready = async () => {};
  feed.get = async (index) => structuredClone(entries[index]);
  feed.append = async (entry) => { entries.push(structuredClone(entry)); feed.emit("append"); };
  return feed;
}
const sdk = {
  publicKey: Buffer.alloc(32, 7),
  corestore: { get: ({ name }) => feeds.get(name) || feeds.set(name, fakeFeed()).get(name) },
  join() {},
  async leave() {},
  swarm,
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(action, method, body, roomKey) {
  const qs = `hyper://chat?action=${action}${roomKey ? `&roomKey=${roomKey}` : ""}`;
  const res = await handleChatRequest({ url: qs, method, json: async () => body ?? {} }, sdk);
  return JSON.parse(await res.text());
}
const directChats = async () => (await call("get-rooms", "GET")).rooms.filter((room) => room.isDM);
async function until(check, label) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("one chat per person across devices", () => {
  let dir;
  const devices = [];

  // A device of Bob's (or Carol's) that connects, proves the rooms given and
  // the person it is, and keeps what it is sent.
  async function connect(keyPair, roomKeys, link) {
    const pair = await securePair({ clientKeyPair: keyPair });
    const device = { pair, frames: [] };
    swarm.emit("connection", pair.serverStream, { topics: roomKeys.map((roomKey) => deriveTopic(roomKey)) });
    let buffer = "";
    await new Promise((opened) => {
      device.transport = attachChatTransport(pair.clientStream, (raw) => {
        buffer += raw.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) if (line) try { device.frames.push(JSON.parse(line)); } catch {}
      }, { onopen: opened });
    });
    device.send = (frame) => device.transport.send(JSON.stringify(frame) + "\n");
    await until(() => device.frames.some((f) => f.type === "topics"), "our proofs");
    device.transport.send(topicsFrame(pair.clientStream, roomKeys));
    device.send({
      type: "profile", peerId: short(keyPair), username: "bob", bio: "", avatar: null,
      rooms: roomKeys.map(wireRoom), person: makePersonProof(link, full(keyPair)),
    });
    await until(async () => (await call("get-rooms", "GET")).peerProfiles[short(keyPair)]?.person === personKey(link), "the device proven");
    devices.push(device);
    return device;
  }

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "peerchat-dm-devices-"));
    // Bob's second desktop and his phone, each with its label.
    const dm = (roomKey, device, extra) => ({
      roomKey, name: "bob@desktop", isHost: false, bio: "", link: "", avatar: null,
      isDM: true, dmWith: short(device), dmWithKey: full(device), pendingAcceptance: false,
      createdAt: 1000, joinedAt: 1000, createdBy: short(device), createdByName: "bob@desktop",
      isPinned: false, isMuted: false, unreadCount: 0, unreadMentions: 0, lastMessage: null, members: {},
      ...extra,
    });
    const said = (device, text, ts) => ({ id: `${short(device)}-${ts}`, sender: short(device), sn: "bob", message: text, ts });
    feeds.set(`chat-${WITH_DESKTOP}`, fakeFeed([said(BOB_DESKTOP, "from his desktop", 2000)]));
    feeds.set(`chat-${WITH_PHONE}`, fakeFeed([said(BOB_PHONE, "from his phone", 3000)]));
    writeFileSync(path.join(dir, "chat.json"), JSON.stringify({
      v: 1, profile: { username: "ada", bio: "", at: 1000 }, link: ADA, siblings: [],
      // What an earlier PeerChat kept: each device's person, as it proved it.
      peerProfiles: {
        [short(BOB_DESKTOP)]: { username: "bob@desktop", person: BOB_PERSON, fullKey: full(BOB_DESKTOP) },
        [short(BOB_PHONE)]: { username: "bob@mobile", person: BOB_PERSON, fullKey: full(BOB_PHONE) },
      },
      pendingDMs: {
        [KEPT_REQUEST]: { roomKey: KEPT_REQUEST, fromId: short(BOB_PHONE), fromKey: full(BOB_PHONE), fromUsername: "bob@mobile", receivedAt: 5000 },
      },
      rooms: {
        [WITH_DESKTOP]: dm(WITH_DESKTOP, BOB_DESKTOP, { unreadCount: 2 }),
        [WITH_PHONE]: dm(WITH_PHONE, BOB_PHONE, { name: "bob@mobile", unreadCount: 3 }),
        [SAME_DEVICE]: dm(SAME_DEVICE, BOB_DESKTOP, { unreadCount: 1 }),
      },
      leftRooms: { [LEFT_CHAT]: Date.now() - 60_000, [LEFT_OFFER]: Date.now() - 60_000 },
    }));
    initChat(sdk, { storagePath: path.join(dir, "chat.json") });
    await sleep(200);
  });

  after(async () => {
    for (const device of devices) {
      try { device.transport.close(); } catch {}
      await device.pair.close().catch(() => {});
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("shows chats an earlier PeerChat kept apart as one, with everything said in each", async () => {
    const shown = await until(async () => {
      const chats = await directChats();
      return chats.length === 1 && !(await call("get-rooms", "GET")).pendingDMs[KEPT_REQUEST] ? chats[0] : null;
    }, "one chat with Bob");
    assert.equal(shown.roomKey, WITH_DESKTOP);
    // Bob on all his devices, not one of them.
    assert.equal(shown.name, "bob");
    assert.equal(shown.unreadCount, 6);
    const { movedRooms } = await call("get-rooms", "GET");
    assert.equal(movedRooms[WITH_PHONE], WITH_DESKTOP);
    assert.equal(movedRooms[SAME_DEVICE], WITH_DESKTOP);
    assert.equal(movedRooms[KEPT_REQUEST], WITH_DESKTOP, "the request kept beside it opened into it");
    const texts = (await call("get-history", "GET", null, WITH_DESKTOP)).messages.map((m) => m.message);
    assert.ok(texts.includes("from his desktop"));
    assert.ok(texts.includes("from his phone"));
    // Search finds it in the chat it shows in.
    const { results } = await call("search-messages", "POST", { q: "his phone" });
    assert.equal(results[0]?.roomKey, WITH_DESKTOP);
    // Anything written in one of the others goes to the one shown.
    const { sent } = await call("send", "POST", { message: "hi bob" }, WITH_PHONE);
    assert.equal(sent.roomKey, WITH_DESKTOP);
    assert.equal(feeds.get(`chat-${WITH_DESKTOP}`).length, 2);
  });

  it("opens a request from another device of someone you talk to into that chat", async () => {
    const tablet = await connect(BOB_TABLET, [], BOB);
    tablet.send({ type: "dm-invite", roomKey: FROM_TABLET, fromId: short(BOB_TABLET), fromUsername: "bob", toId: LOCAL_ID, ticket: dmTicket(BOB, FROM_TABLET) });
    await until(() => tablet.frames.find((f) => f.type === "dm-accept"), "the answer");
    const { pendingDMs, movedRooms } = await call("get-rooms", "GET");
    assert.equal(pendingDMs[FROM_TABLET], undefined, "no request to answer");
    assert.equal(movedRooms[FROM_TABLET], WITH_DESKTOP);
    assert.equal((await directChats()).length, 1);

    // Somebody this person does not talk to still asks.
    const carol = await connect(CAROL, [], createLink("desktop"));
    carol.send({ type: "dm-invite", roomKey: FROM_CAROL, fromId: short(CAROL), fromUsername: "carol", toId: LOCAL_ID });
    await until(async () => (await call("get-rooms", "GET")).pendingDMs[FROM_CAROL], "carol's request");
    assert.equal((await directChats()).some((room) => room.roomKey === FROM_CAROL), false);
  });

  it("hands Bob's own ticket to his device that lacks the chat, once a connection", async () => {
    const tablet = devices[0];
    tablet.frames.length = 0;
    // His desktop is back, in the chat, with his ticket for it.
    const desktop = await connect(BOB_DESKTOP, [WITH_DESKTOP], BOB);
    desktop.send({ type: "join", room: wireRoom(WITH_DESKTOP), peerId: short(BOB_DESKTOP), username: "bob", ts: 1000, ticket: dmTicket(BOB, WITH_DESKTOP) });
    const offer = await until(() => tablet.frames.find((f) => f.type === "dm-invite" && f.roomKey === WITH_DESKTOP), "the chat offered");
    assert.equal(offer.open, true);
    assert.equal(offer.yourTicket, dmTicket(BOB, WITH_DESKTOP));
    assert.equal(offer.toId, short(BOB_TABLET));
    assert.equal(offer.createdAt, 1000);
    assert.equal(offer.ticket, dmTicket(ADA, WITH_DESKTOP));
    desktop.send({ type: "join", room: wireRoom(WITH_DESKTOP), peerId: short(BOB_DESKTOP), username: "bob", ts: 1000, ticket: dmTicket(BOB, WITH_DESKTOP) });
    await sleep(300);
    assert.equal(tablet.frames.filter((f) => f.type === "dm-invite" && f.roomKey === WITH_DESKTOP).length, 1);
  });

  it("opens a chat another of this person's devices began, from this person's ticket", async () => {
    const desktop = devices[2];
    const began = Date.now() - 3_600_000;
    // Not this person's ticket for it: never opened by it.
    devices[1].send({ type: "dm-invite", roomKey: NOT_YOURS, fromId: short(CAROL), fromUsername: "carol", toId: LOCAL_ID, open: true, createdAt: began, yourTicket: dmTicket(createLink("desktop"), NOT_YOURS) });
    desktop.send({ type: "dm-invite", roomKey: OFFERED, fromId: short(BOB_DESKTOP), fromUsername: "bob", toId: LOCAL_ID, open: true, createdAt: began, yourTicket: dmTicket(ADA, OFFERED), ticket: dmTicket(BOB, OFFERED) });
    const opened = await until(async () => (await call("get-rooms", "GET")).movedRooms[OFFERED], "the chat opened");
    assert.equal(opened, WITH_DESKTOP);
    const rooms = await call("get-rooms", "GET");
    assert.equal(rooms.pendingDMs[OFFERED], undefined);
    assert.ok(rooms.pendingDMs[NOT_YOURS], "a request, as before");
  });

  it("messaging another of Bob's devices opens the chat with Bob, and asks it in", async () => {
    // One with a chat of its own, shown in this one.
    assert.equal((await call("join-dm", "POST", { toId: short(BOB_PHONE), toUsername: "bob@mobile" })).roomKey, WITH_DESKTOP);
    // And one in no chat yet, which proved it is Bob.
    const laptop = await connect(BOB_LAPTOP, [], BOB);
    laptop.frames.length = 0;
    const { roomKey } = await call("join-dm", "POST", { toId: short(BOB_LAPTOP), toUsername: "bob@desktop2" });
    assert.equal(roomKey, WITH_DESKTOP);
    const offer = await until(() => laptop.frames.find((f) => f.type === "dm-invite" && f.roomKey === WITH_DESKTOP), "the chat offered");
    assert.equal(offer.yourTicket, dmTicket(BOB, WITH_DESKTOP));
    assert.equal((await directChats()).length, 1);
    assert.equal((await call("get-rooms", "GET")).rooms.some((room) => room.dmWith === short(BOB_LAPTOP)), false, "no second request");
  });

  it("a chat with Bob this device left comes back only as a request", async () => {
    const watch = await connect(BOB_WATCH, [], BOB);
    watch.send({ type: "dm-invite", roomKey: LEFT_CHAT, fromId: short(BOB_WATCH), fromUsername: "bob", toId: LOCAL_ID, ticket: dmTicket(BOB, LEFT_CHAT) });
    // And as a chat another of this person's devices has with him.
    watch.send({ type: "dm-invite", roomKey: LEFT_OFFER, fromId: short(BOB_WATCH), fromUsername: "bob", toId: LOCAL_ID, open: true, createdAt: Date.now() - 3_600_000, yourTicket: dmTicket(ADA, LEFT_OFFER), ticket: dmTicket(BOB, LEFT_OFFER) });
    await until(async () => {
      const { pendingDMs } = await call("get-rooms", "GET");
      return pendingDMs[LEFT_CHAT] && pendingDMs[LEFT_OFFER];
    }, "both asked");
    await sleep(300);
    const { rooms, movedRooms } = await call("get-rooms", "GET");
    for (const roomKey of [LEFT_CHAT, LEFT_OFFER]) {
      assert.equal(rooms.some((room) => room.roomKey === roomKey), false, roomKey);
      assert.equal(movedRooms[roomKey], undefined, roomKey);
    }
    assert.equal(watch.frames.some((f) => f.type === "dm-accept"), false);
    assert.equal((await directChats()).length, 1);
  });

  it("leaving the chat with Bob leaves every chat with him shown in it, and tells him", async () => {
    const desktop = devices[2];
    desktop.frames.length = 0;
    const { movedRooms } = await call("get-rooms", "GET");
    const inside = Object.keys(movedRooms).filter((roomKey) => movedRooms[roomKey] === WITH_DESKTOP);
    assert.ok(inside.length >= 4);
    await call("delete-room", "POST", {}, WITH_DESKTOP);
    assert.equal((await directChats()).length, 0);
    const after = await call("get-rooms", "GET");
    for (const roomKey of inside) assert.equal(after.movedRooms[roomKey], undefined);
    assert.ok(after.pendingDMs[FROM_CAROL], "carol still asks");
    await until(() => desktop.frames.find((f) => f.type === "leave"), "his desktop told");
  });
});
