// The PeerChat file on a desktop: room keys were locked one by one, but each
// was also its room's name in the list, in the clear, and a room's hourly key
// chain was not locked at all. Now the whole file is locked with the system's
// safe storage, in the form PeerSky's own locked files take.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { loadDesktop } from "./desktops.mjs";

const ROOM = "ab".repeat(32);
const CHAIN_SECRET = "cd".repeat(32);
const LINK_KEY = "ef".repeat(32);

// Stands in for the Keychain, DPAPI or the keyring: what it locks only it
// opens. Each "computer" has a secret of its own.
function safeStorage(secret = "this-computer", backend = "keychain") {
  const pad = Buffer.from(secret);
  const xor = (bytes) => Buffer.from(bytes.map((b, i) => b ^ pad[i % pad.length]));
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: (text) => Buffer.concat([Buffer.from("v10"), xor(Buffer.from(text, "utf8"))]),
    decryptString: (bytes) => {
      const body = xor(bytes.subarray(3)).toString("utf8");
      if (bytes.subarray(0, 3).toString() !== "v10" || !body.startsWith("{") && !/^[0-9a-f]+$/.test(body)) throw new Error("Not this computer's");
      return body;
    },
  };
}

function fakeSdk() {
  const swarm = new EventEmitter();
  swarm.flush = async () => {};
  const feed = () => {
    const f = new EventEmitter();
    f.length = 0;
    f.ready = async () => {};
    f.get = async () => { throw new Error("empty"); };
    f.append = async () => { f.length++; };
    return f;
  };
  return { publicKey: Buffer.alloc(32, 7), corestore: { get: () => feed() }, join() {}, swarm };
}

function chatFile(dir) {
  const storagePath = path.join(dir, "peersky-chat-rooms.json");
  writeFileSync(storagePath, JSON.stringify({
    v: 1,
    profile: { username: "ada" },
    peerProfiles: {},
    pendingDMs: {},
    link: { key: LINK_KEY, origin: "desktop", labels: ["mobile"] },
    rooms: {
      [ROOM]: {
        roomKey: ROOM, name: "Trip planning", isHost: true, createdAt: 1, members: {},
        chain: { first: 1, secret: CHAIN_SECRET },
      },
    },
  }));
  return storagePath;
}

let n = 0;
async function start(storagePath, store) {
  const mod = await loadDesktop(`locked-${++n}`);
  mod.initChat(fakeSdk(), { storagePath, ...(store ? { safeStorage: store } : {}) });
  return mod;
}

async function rooms(mod, sdk = fakeSdk()) {
  const res = await mod.handleChatRequest({ url: "hyper://chat?action=get-rooms", method: "GET", json: async () => ({}) }, sdk);
  const body = JSON.parse(await res.text());
  return Array.isArray(body.rooms) ? body.rooms : Object.values(body.rooms || body);
}

// What PeerSky beta 30 and older did with a locked file: read it as a bare
// list of rooms, the oldest form of the file, and save that list back.
function readByBeta30(storagePath) {
  const file = JSON.parse(readFileSync(storagePath, "utf8"));
  const list = {};
  for (const [id, r] of Object.entries(file)) list[id] = { ...r, moderation: { links: true } };
  writeFileSync(storagePath, JSON.stringify({ v: 1, profile: {}, peerProfiles: {}, pendingDMs: {}, blockedPeers: {}, rooms: list }));
}

async function profile(mod) {
  const res = await mod.handleChatRequest({ url: "hyper://chat?action=get-profile", method: "GET", json: async () => ({}) }, fakeSdk());
  return JSON.parse(await res.text());
}

describe("the PeerChat file, locked whole", () => {
  it("locks a file from before at the first start: no room key, key chain, link or room name shows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    const store = safeStorage();
    await start(storagePath, store);
    const onDisk = readFileSync(storagePath, "utf8");
    assert.ok(JSON.parse(onDisk)["peersky-sealed"] === 1);
    for (const secret of [ROOM, CHAIN_SECRET, LINK_KEY, "Trip planning"]) assert.ok(!onDisk.includes(secret), secret);

    // The next start opens it, every room and the link as they were.
    const again = await start(storagePath, store);
    const list = await rooms(again);
    assert.equal(list.length, 1);
    assert.equal(list[0].roomKey, ROOM);
    assert.equal(list[0].name, "Trip planning");
  });

  it("keeps nothing locked twice inside, so a backup carries it to another computer whole", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    const store = safeStorage();
    await start(storagePath, store);
    const sealed = JSON.parse(readFileSync(storagePath, "utf8"));
    // What PeerSky's backup packs: the file opened with this computer's lock.
    const inside = JSON.parse(store.decryptString(Buffer.from(sealed.data, "base64")));
    assert.equal(inside.plain, true);
    assert.equal(inside.link.key, LINK_KEY);
    assert.equal(inside.rooms[ROOM].roomKey, ROOM);

    // Restored on another computer, it opens there and is locked with its lock.
    writeFileSync(storagePath, JSON.stringify(inside));
    const other = safeStorage("another-computer");
    const there = await start(storagePath, other);
    assert.equal((await rooms(there))[0].roomKey, ROOM);
    const relocked = JSON.parse(readFileSync(storagePath, "utf8"));
    assert.equal(JSON.parse(other.decryptString(Buffer.from(relocked.data, "base64"))).rooms[ROOM].roomKey, ROOM);
  });

  it("never writes over a locked file this computer cannot open, which would lose every room", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    await start(storagePath, safeStorage());
    const before = readFileSync(storagePath, "utf8");
    const elsewhere = await start(storagePath, safeStorage("another-computer"));
    const res = await elsewhere.handleChatRequest({ url: "hyper://chat?action=create-key", method: "POST", json: async () => ({ name: "New" }) }, fakeSdk());
    await res.text();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(readFileSync(storagePath, "utf8"), before);
  });

  // A send to another device stops while the file is locked, instead of going
  // with no name and no rooms, and tries the file again before it gives up.
  it("says when the file did not open, and opens it on a later try", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    const store = safeStorage();
    await start(storagePath, store);
    let held = true;
    const heldBack = { ...store, decryptString: (bytes) => { if (held) throw new Error("held back"); return store.decryptString(bytes); } };
    const mod = await start(storagePath, heldBack);
    assert.equal(mod.chatDataLocked(), true);
    assert.equal(mod.exportChatTransfer({ targetType: "mobile" }), null);
    assert.equal(mod.chatDataLocked({ retry: true }), true);

    held = false;
    assert.equal(mod.chatDataLocked(), true);
    assert.equal(mod.chatDataLocked({ retry: true }), false);
    assert.equal(mod.exportChatTransfer({ targetType: "mobile" }).profile.username, "ada");
    // Written to again now that it opened.
    const res = await mod.handleChatRequest({ url: "hyper://chat?action=create-key", method: "POST", json: async () => ({ name: "New" }) }, fakeSdk());
    await res.text();
    await new Promise((r) => setTimeout(r, 50));
    const inside = JSON.parse(store.decryptString(Buffer.from(JSON.parse(readFileSync(storagePath, "utf8")).data, "base64")));
    assert.equal(Object.keys(inside.rooms).length, 2);
  });

  it("brings back the rooms and name after beta 30 read the locked file as a list of rooms", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    const store = safeStorage();
    await start(storagePath, store);
    readByBeta30(storagePath);
    assert.ok(JSON.parse(readFileSync(storagePath, "utf8")).rooms.data[0]);

    const mod = await start(storagePath, store);
    const list = await rooms(mod);
    assert.deepEqual(list.map((r) => [r.roomKey, r.name]), [[ROOM, "Trip planning"]]);
    assert.equal((await profile(mod)).username, "ada");
    // Locked again as it was, with no trace of the wrong read.
    const inside = JSON.parse(store.decryptString(Buffer.from(JSON.parse(readFileSync(storagePath, "utf8")).data, "base64")));
    assert.deepEqual(Object.keys(inside.rooms), [ROOM]);
    assert.equal(inside.link.key, LINK_KEY);
  });

  it("unfolds a file read wrong, locked by this build, and read wrong again", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    const store = safeStorage();
    await start(storagePath, store);
    readByBeta30(storagePath);
    // A build from before this fix locked the wrong read as it found it.
    const wrong = JSON.parse(readFileSync(storagePath, "utf8"));
    writeFileSync(storagePath, JSON.stringify({ "peersky-sealed": 1, data: store.encryptString(JSON.stringify({ ...wrong, plain: true })).toString("base64") }));
    readByBeta30(storagePath);

    const mod = await start(storagePath, store);
    assert.deepEqual((await rooms(mod)).map((r) => r.roomKey), [ROOM]);
    assert.equal((await profile(mod)).username, "ada");
  });

  it("keeps the locked text of a file read wrong on another computer, which cannot open it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    await start(storagePath, safeStorage());
    readByBeta30(storagePath);
    const other = safeStorage("another-computer");
    const elsewhere = await start(storagePath, other);
    await rooms(elsewhere);
    await new Promise((r) => setTimeout(r, 50));
    const sealed = JSON.parse(readFileSync(storagePath, "utf8"));
    const kept = JSON.parse(other.decryptString(Buffer.from(sealed.data, "base64")));
    const text = Object.keys(kept.rooms.data).filter((k) => /^\d+$/.test(k)).map((k) => kept.rooms.data[k]).join("");
    assert.ok(text.length > 100, "the locked text is still in the file");
  });

  it("writes the file as before where the system has no real safe storage", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = chatFile(dir);
    await start(storagePath, safeStorage("basic", "basic_text"));
    const onDisk = JSON.parse(readFileSync(storagePath, "utf8"));
    assert.equal(onDisk["peersky-sealed"], undefined);
    assert.ok(onDisk.rooms[ROOM]);
  });

  it("reads a file whose keys were locked one by one, as every desktop has now", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "peerchat-locked-"));
    const storagePath = path.join(dir, "peersky-chat-rooms.json");
    const store = safeStorage();
    const lockOne = (v) => store.encryptString(v).toString("base64");
    writeFileSync(storagePath, JSON.stringify({
      v: 1, profile: { username: "ada" }, peerProfiles: {}, pendingDMs: {},
      link: { key: lockOne(LINK_KEY), origin: "desktop", labels: [] },
      rooms: { [ROOM]: { roomKey: lockOne(ROOM), name: "Trip planning", isHost: true, createdAt: 1, members: {} } },
    }));
    const mod = await start(storagePath, store);
    assert.equal((await rooms(mod))[0].roomKey, ROOM);
    const inside = JSON.parse(store.decryptString(Buffer.from(JSON.parse(readFileSync(storagePath, "utf8")).data, "base64")));
    assert.equal(inside.rooms[ROOM].roomKey, ROOM);
    assert.equal(inside.link.key, LINK_KEY);
  });
});
