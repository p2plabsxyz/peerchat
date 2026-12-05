// The chat list puts the chat with the newest message on top. Your chat with
// yourself ("You") dropped down the list right after you wrote in it: what
// your other device wrote while this one was off came in after yours, older,
// and took the chat's line and its place. Two of one person's desktops here,
// linked, each running its own copy of p2p.js (see desktops.mjs) over a
// hyperdht testnet bound to 127.0.0.1 with no public bootstrap nodes, so
// nothing leaves this machine. PeerSky Mobile checks the same in
// test/protocol/peerchat-list-order.test.mjs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import b4a from "b4a";
import crypto from "hypercore-crypto";
import HyperDHT from "hyperdht";
import createTestnet from "hyperdht/testnet.js";
import Hyperswarm from "hyperswarm";

import { PRE_JOINED_ROOM_KEY } from "../rooms.js";
import { wireRoom } from "./helpers.mjs";
import { chatCaller, loadDesktop, memoryStore } from "./desktops.mjs";

const WAIT_MS = 20_000;
// p2p.js saves two seconds after a change, so a desktop starts again no
// sooner than that after it quit.
const SAVE_DELAY_MS = 2_500;
const REPUBLIC = wireRoom(PRE_JOINED_ROOM_KEY);
const LINK = { key: "7c".repeat(32), origin: "desktop", labels: ["desktop1"] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

let testnet = null;
let root = "";
let home, work;
let you = "";
let trip = "";

function makeDevice(letter, label) {
  const keyPair = crypto.keyPair();
  const device = {
    letter,
    keyPair,
    id: b4a.toString(keyPair.publicKey, "hex").slice(0, 8),
    storagePath: path.join(root, `${letter}.json`),
    logs: new Map(),
    starts: 0,
    stoppedAt: 0,
  };
  writeFileSync(device.storagePath, JSON.stringify({
    v: 1, peerProfiles: {}, pendingDMs: {}, rooms: {},
    profile: { username: "Test Ada" }, device: { label }, link: LINK,
    leftRooms: { [PRE_JOINED_ROOM_KEY]: Date.now() },
  }));
  return device;
}

async function start(device) {
  await sleep(device.stoppedAt + SAVE_DELAY_MS - Date.now());
  const dht = new HyperDHT({ bootstrap: testnet.bootstrap, host: "127.0.0.1", ephemeral: true });
  for (const node of dht.bootstrapNodes) assert.equal(node.host, "127.0.0.1");
  const swarm = new Hyperswarm({ keyPair: device.keyPair, dht });
  const sdk = {
    publicKey: device.keyPair.publicKey,
    swarm,
    corestore: memoryStore(device.logs, device.keyPair),
    join: (topic, opts) => {
      if (b4a.toString(topic, "hex") === REPUBLIC) throw new Error("P2P Republic is off limits here");
      return swarm.join(topic, opts);
    },
    leave: (topic) => swarm.leave(topic),
  };
  device.starts += 1;
  const mod = await loadDesktop(`list-order-${device.letter}${device.starts}`);
  mod.initChat(sdk, { storagePath: device.storagePath, keyPair: device.keyPair });
  Object.assign(device, { mod, sdk, swarm, dht, call: chatCaller(mod, sdk) });
  await swarm.flush();
}

async function stop(device) {
  await device.swarm.destroy();
  await device.dht.destroy();
  device.stoppedAt = Date.now();
}

async function waitFor(check, what) {
  const until = Date.now() + WAIT_MS;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

// The chat list as the page orders it (renderRoomList in app.js).
async function chatList(device) {
  const { rooms } = await device.call("get-rooms", "GET");
  return rooms.sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return (b.lastMessage?.timestamp || b.createdAt || 0) - (a.lastMessage?.timestamp || a.createdAt || 0);
  });
}

async function say(device, roomKey, text) {
  const reply = await device.call("send", "POST", { message: text }, roomKey);
  assert.ok(reply.sent?.id, reply.error);
  return reply.sent;
}

const shownIds = async (device, roomKey) => ((await device.call("get-history", "GET", null, roomKey)).messages || []).map((message) => message.id);
const inRoomWith = async (device, other, roomKey) => (await device.call("net-status", "GET")).peers
  .some((peer) => peer.id === other.id && peer.rooms.includes(roomKey));

describe("the chat list after another of your devices catches up", () => {
  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), "peerchat-list-order-"));
    testnet = await createTestnet(3, { host: "127.0.0.1" });
    home = makeDevice("a", "");
    work = makeDevice("b", "desktop1");
    // One after another, as devices start.
    await start(home);
    await start(work);
    const knows = async (device, other) => (await device.call("get-profile", "GET")).siblings.includes(other.id);
    await waitFor(async () => (await knows(home, work)) && (await knows(work, home)), "the two desktops to know each other as one person's");

    // A room with friends in it, on both.
    trip = (await home.call("create-key", "POST", { name: "Trip planning" })).roomKey;
    await home.call("join", "POST", {}, trip);
    await work.call("join", "POST", {}, trip);

    // Your chat with yourself, which the other desktop takes by itself.
    you = (await home.call("join-dm", "POST", { toId: work.id, toUsername: "Test Ada" })).roomKey;
    const taken = async (device) => (await device.call("get-rooms", "GET")).rooms.some((room) => room.roomKey === you && !room.pendingAcceptance);
    await waitFor(async () => (await taken(home)) && (await taken(work)), "both desktops to have the chat with yourself");
    await waitFor(async () => (await inRoomWith(work, home, you)) && (await inRoomWith(work, home, trip)), "the desktops to meet in both chats");
  });

  after(async () => {
    for (const device of [home, work]) {
      await device?.swarm?.destroy().catch(() => {});
      await device?.dht?.destroy().catch(() => {});
    }
    await testnet?.destroy();
    // The last saves land before the folder goes.
    await sleep(SAVE_DELAY_MS);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("keeps \"You\" on top with your newest message when an older one comes in after it", async () => {
    // Written on the home desktop while the work one is off.
    await stop(work);
    const early = await say(home, you, "written at home while work was off");
    await sleep(50);
    await stop(home);

    // The work desktop starts alone: something in the trip room, then a note to yourself.
    await start(work);
    await say(work, trip, "trip plan for saturday");
    await sleep(5);
    await say(work, you, "note written at work");
    let list = await chatList(work);
    assert.deepEqual(list.map((room) => room.name), ["You", "Trip planning"]);

    // The home desktop comes back and its message reaches work, older than
    // everything work wrote.
    await start(home);
    await waitFor(async () => (await shownIds(work, you)).includes(early.id), "the home desktop's message on work");

    list = await chatList(work);
    assert.deepEqual(list.map((room) => room.name), ["You", "Trip planning"]);
    assert.equal(list[0].lastMessage.message, "note written at work");
  });
});
