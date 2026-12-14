// Direct chats with someone whose devices are on an older PeerChat, which
// keeps each chat with one person apart. This side shows them as one, and
// still has to reach whichever of their devices is online, and take their
// answers as that older PeerChat meant them. Mirrors peersky-mobile's
// test/protocol/peerchat-dm-older-devices.test.mjs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import SecretStream from "@hyperswarm/secret-stream";

import { deriveTopic, handleChatRequest, initChat } from "../p2p.js";
import { attachChatTransport } from "../transport.js";
import { createLink, dmTicket } from "../lib/device-link.js";
import { makeRotatingRoomKey, newKeyChain } from "../lib/key-chain.js";
import { makePersonProof, personKey } from "../lib/person-proof.js";
import { securePair, topicsFrame, wireRoom } from "./helpers.mjs";

// Two chats with Bob, kept apart by his older PeerChat: one with his desktop,
// whose keys rotate, shown here as the one chat for its lower key, and one his
// phone began.
const FROM_PHONE = "d2".repeat(32);
const SHOWN = (() => {
  for (;;) {
    const key = makeRotatingRoomKey();
    if (key < FROM_PHONE) return key;
  }
})();
// A request still waiting on Carol.
const ASKED = "d5".repeat(32);

const ADA = { key: "cd".repeat(32), origin: "desktop", labels: ["mobile"] };
const BOB = createLink("desktop");
const BOB_PERSON = personKey(BOB);
const BOB_DESKTOP = SecretStream.keyPair(Buffer.alloc(32, 51));
const BOB_PHONE = SecretStream.keyPair(Buffer.alloc(32, 52));
const BOB_TABLET = SecretStream.keyPair(Buffer.alloc(32, 53));
const CAROL = SecretStream.keyPair(Buffer.alloc(32, 54));
const full = (keyPair) => keyPair.publicKey.toString("hex");
const short = (keyPair) => full(keyPair).slice(0, 8);
const PHONE_SAID = `${short(BOB_PHONE)}-3000`;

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
const feedOf = (roomKey) => feeds.get(`chat-${roomKey}`) || feeds.set(`chat-${roomKey}`, fakeFeed()).get(`chat-${roomKey}`);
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
const roomOf = async (roomKey) => (await call("get-rooms", "GET")).rooms.find((room) => room.roomKey === roomKey);
async function until(check, label) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("direct chats with someone on an older PeerChat", () => {
  let dir;
  const devices = new Map();

  // A device that connects, proves the rooms given and the person it is, and
  // keeps what it is sent.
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
    // And online here in the rooms it proved, on this connection.
    await until(async () => (await call("net-status", "GET")).peers.some((peer) =>
      peer.id === short(keyPair) && roomKeys.every((roomKey) => peer.rooms?.includes(roomKey))), "the device online");
    devices.set(full(keyPair), device);
    return device;
  }

  // The device connected already, or now.
  const online = (keyPair, roomKeys, link) => devices.get(full(keyPair)) || connect(keyPair, roomKeys, link);

  async function disconnect(device) {
    for (const [key, value] of devices) if (value === device) devices.delete(key);
    try { device.transport.close(); } catch {}
    await device.pair.close().catch(() => {});
  }

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "peerchat-dm-older-"));
    const dm = (roomKey, device, extra) => ({
      roomKey, name: "bob", isHost: false, bio: "", link: "", avatar: null,
      isDM: true, dmWith: short(device), dmWithKey: full(device), pendingAcceptance: false,
      createdAt: 1000, joinedAt: 1000, createdBy: short(device), createdByName: "bob",
      isPinned: false, isMuted: false, unreadCount: 0, unreadMentions: 0, lastMessage: null, members: {},
      ...extra,
    });
    feeds.set(`chat-${FROM_PHONE}`, fakeFeed([{ id: PHONE_SAID, sender: short(BOB_PHONE), sn: "bob", message: "from his phone", ts: 3000 }]));
    writeFileSync(path.join(dir, "chat.json"), JSON.stringify({
      v: 1, profile: { username: "ada", bio: "", at: 1000 }, link: ADA, siblings: [],
      peerProfiles: {
        [short(BOB_DESKTOP)]: { username: "bob", person: BOB_PERSON, fullKey: full(BOB_DESKTOP) },
        [short(BOB_PHONE)]: { username: "bob", person: BOB_PERSON, fullKey: full(BOB_PHONE) },
      },
      pendingDMs: {},
      rooms: {
        // Bob's ticket for it came with his desktop's answer, so it is offered
        // to his devices that lack it.
        [SHOWN]: dm(SHOWN, BOB_DESKTOP, { dmPerson: BOB_PERSON, partnerTicket: dmTicket(BOB, SHOWN), chain: newKeyChain() }),
        [FROM_PHONE]: dm(FROM_PHONE, BOB_PHONE, { dmPerson: BOB_PERSON }),
        [ASKED]: dm(ASKED, CAROL, { name: "carol", pendingAcceptance: true }),
      },
    }));
    initChat(sdk, { storagePath: path.join(dir, "chat.json") });
    await until(async () => (await call("get-rooms", "GET")).movedRooms[FROM_PHONE] === SHOWN, "one chat with Bob");
  });

  after(async () => {
    for (const device of [...devices.values()]) await disconnect(device);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("a reply goes into the chat their device online is in, and a reaction where its message is", async () => {
    const phone = await connect(BOB_PHONE, [FROM_PHONE], BOB);
    const { sent } = await call("send", "POST", { message: "hi bob" }, SHOWN);
    assert.equal(sent.roomKey, SHOWN, "shown in the one chat here");
    assert.equal(feedOf(FROM_PHONE).length, 2);
    assert.equal(feedOf(SHOWN).length, 0);
    const reply = await until(() => phone.frames.find((f) => f.id === sent.id), "the reply on his phone");
    assert.equal(reply.room, wireRoom(FROM_PHONE));

    // A file with a key of its own goes along, with its key.
    const own = "ab".repeat(32);
    const { sent: file } = await call("send", "POST", {
      message: `hyper://${"ef".repeat(32)}/a.png`, fileName: "a.png", fileSize: 5, fileEnc: true, fileKey: own,
    }, SHOWN);
    assert.equal(file.fileKey, own);
    const kept = (await call("get-history", "GET", null, SHOWN)).messages.find((m) => m.id === file.id);
    assert.equal(kept.roomKey, FROM_PHONE);
    assert.equal(kept.fileKey, own);
    // One sealed with the chat's own key stays in it: that key goes in no other chat.
    const { sent: sealed } = await call("send", "POST", {
      message: `hyper://${"ef".repeat(32)}/b.png`, fileName: "b.png", fileSize: 5, fileEnc: true,
    }, SHOWN);
    assert.equal(sealed.fileKey, undefined);
    assert.equal(feedOf(SHOWN).length, 1);
    assert.equal((await feedOf(SHOWN).get(0)).id, sealed.id);

    await call("react", "POST", { msgId: PHONE_SAID, emoji: "👍" }, SHOWN);
    const reaction = await until(() => phone.frames.find((f) => f.type === "reaction" && f.msgId === PHONE_SAID), "the reaction on his phone");
    assert.equal(reaction.room, wireRoom(FROM_PHONE));
    assert.equal(feedOf(SHOWN).length, 1);

    // His desktop, in the chat shown, comes online: that one again.
    await online(BOB_DESKTOP, [SHOWN], BOB);
    const { sent: later } = await call("send", "POST", { message: "both of you" }, SHOWN);
    assert.equal((await feedOf(SHOWN).get(feedOf(SHOWN).length - 1)).id, later.id);
    // Still one chat with Bob here.
    assert.equal((await call("get-rooms", "GET")).movedRooms[FROM_PHONE], SHOWN);
  });

  it("a device of theirs that turned the chat down is not offered it again", async () => {
    const tablet = await connect(BOB_TABLET, [], BOB);
    const offer = await until(() => tablet.frames.find((f) => f.type === "dm-invite" && f.roomKey === SHOWN), "the chat offered");
    assert.equal(offer.open, true);
    tablet.send({ type: "dm-reject", room: wireRoom(SHOWN), fromId: short(BOB_TABLET), fromUsername: "bob" });
    // Kept with the chat, so a restart does not offer it again either.
    await until(() => {
      try {
        return Object.values(JSON.parse(readFileSync(path.join(dir, "chat.json"), "utf8")).rooms)
          .some((room) => room.declinedBy?.includes(full(BOB_TABLET)));
      } catch { return false; }
    }, "the decline kept");
    assert.equal((await roomOf(SHOWN))?.rejected, false, "still open");

    // Back on another connection, as after a restart.
    await disconnect(tablet);
    const again = await connect(BOB_TABLET, [], BOB);
    await sleep(500);
    assert.equal(again.frames.some((f) => f.type === "dm-invite" && f.roomKey === SHOWN), false, "not offered again");
  });

  it("a decline left on one of their devices never closes a chat they took", async () => {
    // His desktop, which the chat is bound to, turns down a request an older
    // PeerChat kept there after he took it on another device.
    const desktop = await online(BOB_DESKTOP, [SHOWN], BOB);
    desktop.send({ type: "dm-reject", room: wireRoom(SHOWN), fromId: short(BOB_DESKTOP), fromUsername: "bob" });
    await sleep(300);
    const shown = await roomOf(SHOWN);
    assert.ok(shown && !shown.rejected, "still open, and still the chat shown");
    const { sent } = await call("send", "POST", { message: "still here" }, SHOWN);
    assert.ok(sent, "and written in");

    // A request still waiting is declined, as before.
    const carol = await connect(CAROL, [], createLink("desktop"));
    carol.send({ type: "dm-reject", room: wireRoom(ASKED), fromId: short(CAROL), fromUsername: "carol" });
    await until(async () => (await roomOf(ASKED))?.rejected, "carol's decline");
  });
});
