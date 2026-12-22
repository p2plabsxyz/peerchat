// What one person's devices tell each other about what they have read. A chat
// read on one of them is read on the others, what came after stays unread,
// and nobody else hears of it. The end-to-end part runs three desktops over
// real connections on a hyperdht testnet bound to 127.0.0.1 (see
// desktops.mjs): two of Ada's, linked, and Cy's. PeerSky Mobile runs the
// phone's side in test/protocol/peerchat-read-sync.test.mjs, with the same
// frame pinned below.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import b4a from "b4a";
import crypto from "hypercore-crypto";
import HyperDHT from "hyperdht";
import createTestnet from "hyperdht/testnet.js";
import Hyperswarm from "hyperswarm";

import { PRE_JOINED_ROOM_KEY } from "../rooms.js";
import {
  LINK_READ_TYPE, MAX_READS_PER_FRAME, MAX_READ_FRAMES_PER_WINDOW, READ_AHEAD_MS,
  laterRead, newestIn, readAlready, readFrames, readTime, takeReadFrame,
} from "../lib/read-sync.js";
import { wireRoom } from "./helpers.mjs";
import { chatCaller, loadDesktop, memoryStore } from "./desktops.mjs";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const TOPIC = "ab".repeat(32);
const NOW = 1_765_843_200_000;

describe("how far a chat is read, as one device tells another", () => {
  // The phone makes the same bytes (test/protocol/peerchat-read-sync.test.mjs
  // in PeerSky Mobile). The frame names no room at its top level, so a build
  // from before drops it as it drops anything it does not know.
  it("is the same frame on every device, and names no room", () => {
    const [frame] = readFrames([[TOPIC, NOW]]);
    assert.equal(JSON.stringify(frame), `{"type":"link-read","reads":[["${TOPIC}",${NOW}]]}`);
    assert.equal(frame.type, LINK_READ_TYPE);
    assert.equal("room" in frame, false);
    assert.equal("roomKey" in frame, false);
  });

  it("goes a hundred chats to a frame, and only chats it can name", () => {
    const reads = Array.from({ length: 250 }, (_, i) => [i.toString(16).padStart(64, "0"), NOW + i]);
    const frames = readFrames([...reads, ["short", NOW], [TOPIC.toUpperCase(), NOW], [TOPIC, 0], [TOPIC, 1.5], [TOPIC, -1], "junk"]);
    assert.deepEqual(frames.map((frame) => frame.reads.length), [MAX_READS_PER_FRAME, MAX_READS_PER_FRAME, 50]);
    assert.deepEqual(frames.flatMap((frame) => frame.reads), reads);
    assert.deepEqual(readFrames([]), []);
    assert.deepEqual(readFrames(null), []);
  });

  it("is taken checked: each chat once at its latest, no more than a frame holds, never far ahead", () => {
    assert.deepEqual(takeReadFrame({ type: LINK_READ_TYPE, reads: [[TOPIC, NOW], [TOPIC, NOW + 5], [TOPIC, NOW - 5]] }, NOW), [[TOPIC, NOW + 5]]);
    // Upper case is the same topic; anything else is dropped.
    assert.deepEqual(takeReadFrame({ type: LINK_READ_TYPE, reads: [[TOPIC.toUpperCase(), NOW]] }, NOW), [[TOPIC, NOW]]);
    for (const bad of [["xyz", NOW], [TOPIC, 0], [TOPIC, -3], [TOPIC, 2.5], [TOPIC, "1"], [TOPIC], [TOPIC, NOW, 1], {}, null, 7]) {
      assert.deepEqual(takeReadFrame({ type: LINK_READ_TYPE, reads: [bad] }, NOW), [], JSON.stringify(bad));
    }
    assert.deepEqual(takeReadFrame({ type: "link-rooms", reads: [[TOPIC, NOW]] }, NOW), []);
    assert.deepEqual(takeReadFrame({ type: LINK_READ_TYPE, reads: "no" }, NOW), []);
    assert.deepEqual(takeReadFrame(null, NOW), []);
    // A clock far ahead, or a forged time, reads no further than a sender's
    // clock can be ahead of ours.
    assert.deepEqual(takeReadFrame({ type: LINK_READ_TYPE, reads: [[TOPIC, NOW * 2]] }, NOW), [[TOPIC, NOW + READ_AHEAD_MS]]);
    // Past MAX_READS_PER_FRAME the rest is not read at all.
    const many = Array.from({ length: MAX_READS_PER_FRAME + 20 }, (_, i) => [i.toString(16).padStart(64, "0"), NOW]);
    assert.equal(takeReadFrame({ type: LINK_READ_TYPE, reads: many }, NOW).length, MAX_READS_PER_FRAME);
  });

  it("only moves on, a minute past the clock at most, and one still ahead hides nothing", () => {
    assert.equal(READ_AHEAD_MS, 60_000);
    assert.equal(laterRead(0, NOW, NOW), NOW);
    assert.equal(laterRead(NOW, NOW - 1, NOW), NOW);
    assert.equal(laterRead(NOW, NOW + 1, NOW), NOW + 1);
    assert.equal(laterRead(NOW, NOW * 2, NOW), NOW + READ_AHEAD_MS);
    assert.equal(laterRead(NOW, undefined, NOW), NOW);
    assert.equal(laterRead("junk", NOW, NOW), NOW);
    assert.equal(readTime(-1), 0);
    assert.equal(readTime(1.5), 0);
    assert.equal(readTime("5"), 0);
    assert.equal(readTime(5), 5);
    assert.equal(readAlready(NOW - 1, NOW, NOW), true);
    assert.equal(readAlready(NOW, NOW, NOW), true);
    assert.equal(readAlready(NOW + 1, NOW, NOW), false);
    // Read as far as a clock running ahead: what comes meanwhile is new.
    assert.equal(readAlready(NOW - 1, NOW + 1, NOW), false);
    assert.equal(readAlready(NOW, 0, NOW), false);
    // The newest a chat has had, which its preview holds back to the clock.
    assert.equal(newestIn({ newestAt: NOW + 5, lastMessage: { timestamp: NOW } }), NOW + 5);
    assert.equal(newestIn({ lastMessage: { timestamp: NOW } }), NOW);
    assert.equal(newestIn(null), 0);
  });

  it("is taken only from a device proven on its own connection, on a budget of its own", async () => {
    const p2p = await read("p2p.js");
    const branch = p2p.slice(p2p.indexOf("if (msg.type === LINK_READ_TYPE) {"), p2p.indexOf('if (msg.type === "dm-accept") {'));
    assert.match(branch, /const sibling = siblingFor\(conn\);\s+if \(sibling && savedData\.link && consumeReadRate\(sibling\)\) \{/);
    assert.match(p2p, /if \(peer\.readRate\.count >= MAX_READ_FRAMES_PER_WINDOW\) return false;/);
    // Sent only to the person's devices, and once a second at most.
    assert.match(p2p, /function sendReads\(conn, roomKeys\) \{\s+if \(!siblingFor\(conn\) \|\| !savedData\.link\) return;/);
    assert.match(p2p, /if \(!peer\.sibling \|\| peer\.conn\.destroyed\) continue;/);
    assert.equal(MAX_READ_FRAMES_PER_WINDOW, 30);
  });
});

describe("the page, when a chat is read on another device", () => {
  it("counts no less read than the device says, and what was read already is not news", async () => {
    const app = await read("app.js");
    const handler = app.slice(app.indexOf('es.addEventListener("room-read"'), app.indexOf('es.addEventListener("peersCount"'));
    assert.match(handler, /room\.unreadCount = Math\.min\(room\.unreadCount \|\| 0, count\);/);
    assert.match(handler, /room\.unreadMentions = Math\.min\(room\.unreadMentions \|\| 0, /);
    assert.match(handler, /renderRoomList\(\);\s+updateTabTitle\(\);/);
    assert.match(app, /function readAlready\(room, msg\) \{\s+const upTo = Number\(room\?\.readUpTo\) \|\| 0;[^}]*return upTo > 0 && upTo <= Date\.now\(\) && Number\(msg\?\.timestamp\) <= upTo;/);
    assert.match(app, /if \(!alreadyNotified && msg\.emoji && msg\.onOwnMessage === true && !readAlready\(room, msg\)\) \{/);
    const p2p = await read("p2p.js");
    // The backend counts the same way, and reads a chat as far as the newest
    // it has had, not its preview's time.
    assert.match(p2p, /const wasRead = readAlready\(msg\.timestamp, room\.readUpTo\);/);
    assert.match(p2p, /if \(said\) room\.newestAt = laterRead\(room\.newestAt, msg\.timestamp\);/);
    assert.match(p2p, /readTo\(roomKey, newestIn\(room\)\);/);
    // Both the list and every update carry it.
    assert.equal((p2p.match(/readUpTo: readTime\((room|r)\.readUpTo\),/g) || []).length, 2);
  });
});

const WAIT_MS = 20_000;
const REPUBLIC = wireRoom(PRE_JOINED_ROOM_KEY);
const LINK = { key: "5a".repeat(32), origin: "desktop", labels: ["desktop1"] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
// p2p.js saves two seconds after a change. A desktop that quit starts again no
// sooner than that, so the copy that quit has nothing left to write.
const SAVE_DELAY_MS = 2_500;

describe("a chat read on one of Ada's desktops", () => {
  let testnet = null;
  let root = "";
  let roomKey = "";
  const devices = [];
  let ada, adaToo, cy;

  function makeDevice(letter, name, chat) {
    const keyPair = crypto.keyPair();
    const device = {
      letter, name, keyPair, starts: 0, stoppedAt: 0, online: false,
      id: b4a.toString(keyPair.publicKey, "hex").slice(0, 8),
      storagePath: path.join(root, `${letter}.json`),
      logs: new Map(),
    };
    writeFileSync(device.storagePath, JSON.stringify({
      v: 1, peerProfiles: {}, pendingDMs: {}, rooms: {},
      leftRooms: { [PRE_JOINED_ROOM_KEY]: Date.now() },
      ...chat,
    }));
    devices.push(device);
    return device;
  }

  async function start(device) {
    await sleep(device.stoppedAt + SAVE_DELAY_MS - Date.now());
    const dht = new HyperDHT({ bootstrap: testnet.bootstrap, host: "127.0.0.1", ephemeral: true });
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
    const mod = await loadDesktop(`read-sync-${device.letter}${device.starts}`);
    mod.initChat(sdk, { storagePath: device.storagePath, keyPair: device.keyPair });
    Object.assign(device, { mod, sdk, swarm, dht, online: true, call: chatCaller(mod, sdk) });
    await swarm.flush();
  }

  async function stop(device) {
    device.online = false;
    await device.swarm.destroy();
    await device.dht.destroy();
    device.stoppedAt = Date.now();
  }

  async function waitFor(check, what) {
    const until = Date.now() + WAIT_MS;
    while (!(await check())) {
      if (Date.now() > until) throw new Error(`Timed out waiting for ${typeof what === "function" ? await what() : what}`);
      await sleep(50);
    }
  }

  const roomOf = async (device) => (await device.call("get-rooms", "GET")).rooms.find((room) => room.roomKey === roomKey);
  const unread = async (device) => (await roomOf(device))?.unreadCount ?? -1;
  const unreadOf = async () => Object.fromEntries(await Promise.all(devices.map(async (d) => [d.name, await unread(d)])));
  const roomPeers = async (device) => {
    const { peers } = await device.call("net-status", "GET");
    return [...new Set(peers.filter((peer) => peer.rooms.includes(roomKey)).map((peer) => peer.id))].sort();
  };
  const shownIds = async (device) => {
    const { messages = [] } = await device.call("get-history", "GET", null, roomKey);
    return messages.filter((message) => message.type !== "system").map((message) => message.id);
  };

  async function say(from, text) {
    const reply = await from.call("send", "POST", { message: text }, roomKey);
    assert.ok(reply.sent?.id, reply.error);
    return reply.sent;
  }

  before(async () => {
    testnet = await createTestnet(3, { host: "127.0.0.1" });
    root = mkdtempSync(path.join(tmpdir(), "peerchat-read-sync-"));
    ada = makeDevice("a", "Ada", { profile: { username: "ada" }, device: { label: "" }, link: LINK });
    adaToo = makeDevice("b", "Ada's other desktop", { profile: { username: "ada" }, device: { label: "desktop1" }, link: LINK });
    // Someone else, with a link of their own.
    cy = makeDevice("c", "Cy", { profile: { username: "cy" }, device: { label: "" }, link: { key: "6b".repeat(32), origin: "desktop", labels: [] } });
    for (const device of devices) await start(device);

    roomKey = (await ada.call("create-key", "POST", { name: "Book club" })).roomKey;
    await ada.call("join", "POST", {}, roomKey);
    // Ada's other desktop gets the room from the first; Cy joins it.
    await waitFor(async () => !!(await roomOf(adaToo)), "the room on Ada's other desktop");
    await cy.call("join", "POST", {}, roomKey);
    await waitFor(async () => {
      const [a, b, c] = await Promise.all(devices.map(roomPeers));
      return a.length === 2 && b.length === 2 && c.length === 2;
    }, "all three in the room together");
  }, { timeout: 60_000 });

  after(async () => {
    for (const device of devices) {
      if (!device.online) continue;
      await stop(device).catch(() => {});
    }
    await testnet?.destroy();
    await sleep(Math.max(0, ...devices.map((device) => device.stoppedAt)) + SAVE_DELAY_MS - Date.now());
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("is read on the other one, as far as it was read", { timeout: 60_000 }, async () => {
    const sent = [];
    for (const text of ["First", "Second", "Third"]) sent.push(await say(cy, text));
    await waitFor(async () => (await unread(ada)) === 3 && (await unread(adaToo)) === 3, async () => `three unread on both of Ada's: ${JSON.stringify(await unreadOf())}`);

    await ada.call("mark-read", "POST", {}, roomKey);
    await waitFor(async () => (await unread(adaToo)) === 0, async () => `the other desktop to read it too: ${JSON.stringify(await unreadOf())}`);
    const [first, second] = [await roomOf(ada), await roomOf(adaToo)];
    assert.equal(second.readUpTo, first.readUpTo);
    assert.equal(first.readUpTo, Math.max(...sent.map((message) => message.timestamp)));
    assert.ok(second.lastReadTs >= first.readUpTo);
  });

  it("leaves what came after unread, read where it is read", { timeout: 60_000 }, async () => {
    await say(cy, "Fourth");
    await waitFor(async () => (await unread(ada)) === 1 && (await unread(adaToo)) === 1, async () => `one unread on both: ${JSON.stringify(await unreadOf())}`);
    await adaToo.call("mark-read", "POST", {}, roomKey);
    await waitFor(async () => (await unread(ada)) === 0, async () => `the first desktop to read it: ${JSON.stringify(await unreadOf())}`);
  });

  it("tells nobody else: a chat Ada reads stays unread for Cy", { timeout: 60_000 }, async () => {
    await say(ada, "Hello Cy");
    await waitFor(async () => (await unread(cy)) === 1, async () => `Cy to have it unread: ${JSON.stringify(await unreadOf())}`);
    // Read on both of Ada's, and still unread for Cy.
    await ada.call("mark-read", "POST", {}, roomKey);
    await sleep(2_500);
    assert.equal(await unread(cy), 1);
    await cy.call("mark-read", "POST", {}, roomKey);
    // Cy reading it changes nothing for Ada, who wrote it.
    assert.equal(await unread(ada), 0);
    assert.equal(await unread(adaToo), 0);
  });

  it("is read on a desktop that was away when it comes back, history and all", { timeout: 90_000 }, async () => {
    await stop(adaToo);
    await waitFor(async () => (await roomPeers(ada)).length === 1, "Ada's other desktop to go");
    const missed = [await say(cy, "While you were away"), await say(cy, "And again")];
    await waitFor(async () => (await unread(ada)) === 2, async () => `two unread on Ada's: ${JSON.stringify(await unread(ada))}`);
    await ada.call("mark-read", "POST", {}, roomKey);
    const readUpTo = (await roomOf(ada)).readUpTo;
    assert.equal(readUpTo, Math.max(...missed.map((message) => message.timestamp)));

    await start(adaToo);
    await waitFor(async () => {
      const ids = await shownIds(adaToo);
      return missed.every((message) => ids.includes(message.id)) && (await roomOf(adaToo))?.readUpTo === readUpTo;
    }, async () => `the missed messages and the read on the desktop that came back: ${JSON.stringify(await roomOf(adaToo))}`);
    // Whichever came first, the history or the word it was read, it stays read.
    await sleep(1_500);
    assert.equal(await unread(adaToo), 0);
  });
});
