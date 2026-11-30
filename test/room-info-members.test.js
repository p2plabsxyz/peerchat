// Room info's people, in a room where people keep going idle, coming back and
// reconnecting. Each of those drew the whole list again: every row and picture
// made anew and the order taken again, so people jumped up and down and the
// pictures blinked for as long as it was open, in a busy room without a stop.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { holdMemberOrder, memberKey } from "../lib/members.js";

const app = await readFile(new URL("../app.js", import.meta.url), "utf8");

const person = (username, online, idle = false) => ({ id: username.slice(0, 8), username, online, idle });

describe("room info members", () => {
  it("keeps everyone where they were when it opened", () => {
    const opened = holdMemberOrder(null, [person("Ada", true), person("Bea", true), person("Cy", false)]);
    assert.deepEqual(opened.keys, ["ada", "bea", "cy"]);

    // Ada goes idle and Cy comes back: sorted afresh, Cy would be first.
    const later = holdMemberOrder(opened.keys, [person("Cy", true), person("Bea", true), person("Ada", true, true)]);
    assert.deepEqual(later.members.map((m) => m.username), ["Ada", "Bea", "Cy"]);
    assert.equal(later.members[0].idle, true, "the dot changes where it is");
  });

  it("puts someone new at the end and drops someone gone", () => {
    const opened = holdMemberOrder(null, [person("Ada", true), person("Bea", true)]);
    const later = holdMemberOrder(opened.keys, [person("Dee", true), person("Ada", true)]);
    assert.deepEqual(later.keys, ["ada", "dee"]);
  });

  it("keys a row by the person, as the list is collapsed", () => {
    assert.equal(memberKey({ username: "Ada", id: "aaaaaaaa" }), memberKey({ username: "ada", id: "bbbbbbbb" }));
    assert.equal(memberKey({ id: "cccccccc" }), "cccccccc");
  });

  it("changes rows in place instead of drawing the list again", () => {
    const list = app.slice(app.indexOf("const renderMemberList = "), app.indexOf("const countEl = "));
    assert.doesNotMatch(list, /innerHTML/);
    assert.match(list, /holdMemberOrder\(heldOrder, collapseMembers\(rows\)\.sort/);
    assert.match(list, /showMemberRows\(\$\("ri-member-list"\), memberRows, people\)/);

    const rows = app.slice(app.indexOf("function showMemberRows("), app.indexOf('$("chat-header-main")'));
    // A row is made once per person, and its picture set only when it changed.
    assert.match(rows, /let row = rows\.get\(key\);\s+if \(!row\) \{/);
    assert.match(rows, /if \(picture\.getAttribute\("src"\) !== src\) picture\.src = src;/);
    // Names go in as text, never as markup.
    assert.match(rows, /name\.textContent = person\.name/);
    assert.doesNotMatch(rows, /innerHTML/);
    // Moved only when out of place.
    assert.match(rows, /if \(row === at\) at = at\.nextSibling;\s+else list\.insertBefore\(row, at\);/);
  });

  it("draws nothing while Room info is closed", () => {
    assert.match(app, /refreshRoomInfoMembers = \(\) => \{\s+if \(\$\("room-info-modal"\)\?\.classList\.contains\("open"\)\) renderMemberList/);
    // Each opening starts from an empty list, sorted afresh.
    const open = app.slice(app.indexOf('$("chat-header-main")'), app.indexOf("const renderMemberList = "));
    assert.match(open, /let heldOrder = null;\s+const memberRows = new Map\(\);\s+\$\("ri-member-list"\)\.replaceChildren\(\);/);
  });
});
