// A copy of a desktop's store that writes one of its rooms too makes two
// versions of that room's feed. hypercore closes every session of a feed it
// finds two versions of, and PeerChat kept using the closed one: the room
// showed nothing and took nothing in until PeerSky was restarted.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Corestore from "corestore";

import { chatCaller, loadDesktop, writeChatFile } from "./desktops.mjs";

describe("a room whose feed has two versions", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "peerchat-feed-"));
  const store = new Corestore(path.join(dir, "store"));
  const swarm = new EventEmitter();
  swarm.flush = async () => {};
  const streams = [];
  let twin;
  let call;
  let roomKey;

  const history = async () => (await call("get-history", "GET", null, roomKey)).messages
    .filter((message) => !message.type)
    .map((message) => message.message);

  before(async () => {
    await store.ready();
    const keyPair = await store.createKeyPair("noise");
    const sdk = { publicKey: keyPair.publicKey, swarm, corestore: store, join() {}, leave: async () => {} };
    const mod = await loadDesktop("feed-reopen");
    call = chatCaller(mod, sdk);
    writeChatFile(path.join(dir, "chat.json"), "Test Bea");
    mod.initChat(sdk, { storagePath: path.join(dir, "chat.json"), keyPair });
    roomKey = (await call("create-key", "POST", { name: "Night shift" })).roomKey;
    await call("join", "POST", {}, roomKey);
  });

  after(async () => {
    for (const stream of streams) stream.destroy();
    await twin?.close();
    await store.close();
    // The chat file is written a moment after the last change.
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  });

  it("shows its history again and keeps what is sent next", async () => {
    await call("send", "POST", { message: "first" }, roomKey);
    await call("send", "POST", { message: "second" }, roomKey);
    assert.deepEqual(await history(), ["first", "second"]);

    const watch = store.get({ name: `chat-${roomKey}` });
    await watch.ready();
    const closed = new Promise((resolve) => watch.once("close", resolve));
    twin = new Corestore(path.join(dir, "twin"), { primaryKey: store.primaryKey, unsafe: true });
    const copy = twin.get({ name: `chat-${roomKey}`, valueEncoding: "json" });
    await copy.ready();
    for (let i = 0; i <= watch.length; i++) await copy.append({ id: `copy-${i}`, message: "from the copy" });
    const ours = store.replicate(true);
    const theirs = twin.replicate(false);
    streams.push(ours, theirs);
    for (const stream of streams) stream.on("error", () => {});
    ours.pipe(theirs).pipe(ours);
    await closed;

    assert.deepEqual(await history(), ["first", "second"]);
    assert.ok((await call("send", "POST", { message: "third" }, roomKey)).sent);
    assert.deepEqual(await history(), ["first", "second", "third"]);
  });
});
