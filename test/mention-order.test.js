// @ listed people in the order the room met them, or by the alphabet on the
// phone, so whoever was online could sit below a list of people long gone.
// Now it is whoever is online or away first, the newest in the room first,
// and the alphabet only when that ties. A closer match to what was typed
// still comes first. The phone keeps the same order
// (backend/peerchat/mentions.mjs).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { orderMentionCandidates } from "../lib/mentions.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const p2p = readFileSync(new URL("../p2p.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const names = (people, query) => orderMentionCandidates(people, query).map((person) => person.username);

const ROOM = [
  { username: "Test Ana", online: true, joinedAt: 1000 },
  { username: "Test Bea", online: true, joinedAt: 2000 },
  { username: "Test Cal", online: false, joinedAt: 3000 },
  { username: "Test Dan", online: true, joinedAt: 4000 },
  { username: "Test Eve", online: false, joinedAt: 5000 },
  { username: "Test Fay", online: true, joinedAt: 6000 },
];

describe("the order @ offers people in", () => {
  it("puts whoever is online or away first, the newest in the room first", () => {
    assert.deepEqual(names(ROOM, ""), ["Test Fay", "Test Dan", "Test Bea", "Test Ana", "Test Eve", "Test Cal"]);
  });

  it("goes by the alphabet when the join times tie or are not known", () => {
    const people = [
      { username: "zed", online: true, joinedAt: 500 },
      { username: "Bo", online: true, joinedAt: 500 },
      { username: "amy", online: true },
      { username: "Cy", online: false },
      { username: "al", online: false },
    ];
    assert.deepEqual(names(people, ""), ["Bo", "zed", "amy", "al", "Cy"]);
  });

  it("still puts a closer match to what was typed first", () => {
    const people = [
      { username: "Test Ana", online: true, joinedAt: 9000 },
      { username: "Ana", online: false, joinedAt: 1000 },
      { username: "Anabel Test", online: true, joinedAt: 2000 },
    ];
    assert.deepEqual(names(people, "ana"), ["Anabel Test", "Ana", "Test Ana"]);
  });

  it("leaves out anything that is not a person and keeps the list it was given", () => {
    const people = [null, { username: "Ann", online: true, joinedAt: 1 }, { online: true }];
    assert.deepEqual(names(people, ""), ["Ann"]);
    assert.deepEqual(orderMentionCandidates(undefined), []);
    assert.equal(people.length, 3);
  });

  it("is what the popup shows, with each person's dot and join time", () => {
    const popup = app.slice(app.indexOf("function buildMentionPopup("), app.indexOf("function insertMention("));
    assert.match(popup, /orderMentionCandidates\(\s*mentionPeople\(room\)/);
    assert.match(popup, /online: peerPresence\(m\.id\) !== "offline", joinedAt: room\.members\?\.\[m\.id\]\?\.joinedAt/);
  });
});

describe("a member's join time on the page", () => {
  const S = { rooms: {} };
  const context = { S, isOwnId: () => false, peerIdEq: (a, b) => a === b };
  vm.createContext(context);
  const start = app.indexOf("function patchRoomsForPeer(");
  vm.runInContext(app.slice(start, app.indexOf("\n}\n", start) + 2), context);

  it("is never made up from when their profile landed", () => {
    S.rooms = { r1: { members: { aaaa1111: { username: "Ana" } } } };
    context.patchRoomsForPeer("aaaa1111", "Ana", "", null, ["r1"]);
    context.patchRoomsForPeer("bbbb2222", "Bea", "", null, ["r1"]);
    assert.equal(S.rooms.r1.members.aaaa1111.joinedAt, undefined);
    assert.equal(S.rooms.r1.members.bbbb2222.joinedAt, undefined);
  });

  it("comes with their join and stays when a profile follows", () => {
    S.rooms = { r1: { members: {} } };
    context.patchRoomsForPeer("aaaa1111", "Ana", "", null, ["r1"], 1234);
    context.patchRoomsForPeer("aaaa1111", "Ana", "hi", null, ["r1"]);
    assert.equal(S.rooms.r1.members.aaaa1111.joinedAt, 1234);
  });

  it("is the one the backend kept, sent with the join", () => {
    assert.match(app, /patchRoomsForPeer\(peerId, username, bio, peerAvatar, peerRooms, data\.joinedAt\)/);
    assert.match(p2p, /broadcastGlobal\("member-update", \{ peerId: joinPeerId,[^\n]*rooms: \[msg\.roomKey\], joinedAt: room\.members\[joinPeerId\]\.joinedAt \}\)/);
  });
});
