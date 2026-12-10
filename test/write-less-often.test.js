// The PeerChat file holds everyone met in a room, with their pictures. In a
// big room it runs to tens of megabytes, and a busy room asked for it every two
// seconds, each write blocking the main process. A slow write now waits longer
// before the next one, and going away writes what waits at once.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const p2p = readFileSync(new URL("../p2p.js", import.meta.url), "utf8");
const body = (name) => p2p.slice(p2p.indexOf(`function ${name}(`), p2p.indexOf("\n}\n", p2p.indexOf(`function ${name}(`)));

describe("writing the PeerChat file", () => {
  it("waits twenty times as long as the last write took, from 2 to 10 seconds", () => {
    assert.match(p2p, /const PERSIST_DELAY_MS = 2_000;/);
    assert.match(p2p, /const PERSIST_COST_SHARE = 20;/);
    assert.match(p2p, /const PERSIST_MAX_DELAY_MS = 10_000;/);
    assert.match(body("debouncePersist"), /const delay = Math\.min\(PERSIST_MAX_DELAY_MS, Math\.max\(PERSIST_DELAY_MS, persistCostMs \* PERSIST_COST_SHARE\)\);/);
    assert.match(body("debouncePersist"), /\}, delay\);/);
  });

  it("measures each write that went through", () => {
    const persist = body("persistData");
    assert.ok(persist.indexOf("const startedAt = Date.now();") < persist.indexOf("JSON.stringify"));
    assert.match(persist, /renameSync\(temporary, dataPath\);\s+persistCostMs = Date\.now\(\) - startedAt;/);
  });

  it("writes what waits as soon as the person goes away", () => {
    assert.match(body("setPresenceIdle"), /if \(next && persistTimer\) \{\s+clearTimeout\(persistTimer\);\s+persistTimer = null;\s+persistData\(\);\s+\}/);
  });
});
