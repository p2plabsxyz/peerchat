// A picture whose data had not arrived yet said "Attachment could not be
// decrypted". Now it says it is loading, is asked for again until it comes,
// and only one that came and does not open says it can't be opened.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  UnreadableAttachment,
  decryptAttachment,
  encryptAttachment,
  openAttachmentStream,
  sealAttachmentStream,
} from "../lib/attachment-crypto.js";
import {
  RETRY_DELAYS_MS,
  arrivesLater,
  checkAttachmentResponse,
  createQueue,
  createWaits,
  whenArrived,
} from "../lib/attachment-load.js";

const roomKey = () => randomBytes(32).toString("hex");
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start) + start.length));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openAll(parts, key) {
  for await (const _ of openAttachmentStream(parts, key));
}

describe("an attachment that has not arrived", () => {
  it("is told by the drive's answer from one that never will", () => {
    for (const status of [404, 408, 429, 500, 502, 503, 504]) assert.equal(arrivesLater(status), true, String(status));
    for (const status of [400, 401, 403, 410, 415]) assert.equal(arrivesLater(status), false, String(status));
    const ok = { ok: true, status: 200 };
    assert.equal(checkAttachmentResponse(ok), ok);
    assert.throws(() => checkAttachmentResponse({ ok: false, status: 404 }), (error) => !(error instanceof UnreadableAttachment));
    assert.throws(() => checkAttachmentResponse({ ok: false, status: 503 }), (error) => !(error instanceof UnreadableAttachment));
    assert.throws(() => checkAttachmentResponse({ ok: false, status: 403 }), UnreadableAttachment);
  });

  it("is asked for again, a while later each time, until it comes", async () => {
    const waited = [];
    const retried = [];
    let tries = 0;
    const value = await whenArrived(async () => {
      tries += 1;
      if (tries < 4) throw new TypeError("network error");
      return "blob:picture";
    }, {
      shown: () => true,
      wait: async (ms) => { waited.push(ms); },
      retry: (run) => { retried.push(tries); return run(); },
    });
    assert.equal(value, "blob:picture");
    assert.equal(tries, 4);
    assert.deepEqual(waited, RETRY_DELAYS_MS.slice(0, 3));
    // The first try goes at once; the rest take turns.
    assert.deepEqual(retried, [1, 2, 3]);
  });

  it("waits no longer than a minute between tries, however long it takes", async () => {
    const waited = [];
    let tries = 0;
    await whenArrived(async () => {
      if (++tries < 10) throw new Error("HTTP 404");
      return "ok";
    }, { shown: () => true, wait: async (ms) => { waited.push(ms); } });
    assert.equal(Math.max(...waited), 60_000);
    assert.deepEqual(waited.slice(-3), [60_000, 60_000, 60_000]);
  });

  it("stops once the chat no longer shows it", async () => {
    let shown = true;
    let tries = 0;
    const value = await whenArrived(async () => {
      tries += 1;
      throw new Error("HTTP 404");
    }, { shown: () => shown, wait: async () => { shown = false; } });
    assert.equal(value, null);
    assert.equal(tries, 1);
    assert.equal(await whenArrived(async () => { throw new Error("HTTP 404"); }, { shown: () => false, wait: async () => assert.fail("no wait") }), null);
  });

  it("fails at once, with no wait, when it came and does not open", async () => {
    await assert.rejects(
      whenArrived(async () => { throw new UnreadableAttachment("Attachment decryption failed"); }, {
        shown: () => true,
        wait: async () => assert.fail("no wait"),
      }),
      UnreadableAttachment,
    );
  });
});

describe("an attachment that came", () => {
  it("does not open, as its own kind of failure, with another key, cut short or not sealed", async () => {
    const key = roomKey();
    const sealed = await encryptAttachment(new Uint8Array(randomBytes(2048)), key);
    await assert.rejects(decryptAttachment(sealed, roomKey()), UnreadableAttachment);
    await assert.rejects(decryptAttachment(new Uint8Array(randomBytes(64)), key), UnreadableAttachment);
    const framed = [];
    for await (const part of sealAttachmentStream(new Blob([randomBytes(64)]), key, { frameBytes: 16 })) framed.push(part);
    const whole = new Uint8Array(Buffer.concat(framed));
    await assert.rejects(openAll([whole.subarray(0, 16)], key), UnreadableAttachment);
    await assert.rejects(openAll([whole], roomKey()), UnreadableAttachment);
    await assert.rejects(openAll([new Uint8Array(0)], key), UnreadableAttachment);
  });

  it("is still loading when its download breaks off", async () => {
    const key = roomKey();
    const broken = new ReadableStream({
      pull(controller) { controller.error(new TypeError("network error")); },
    });
    await assert.rejects(openAll(broken, key), (error) => !(error instanceof UnreadableAttachment));
  });
});

describe("the waits", () => {
  it("end on their own, or all at once when someone comes online", async () => {
    const waits = createWaits();
    let early = false;
    const long = waits.wait(60_000).then(() => { early = true; });
    const short = waits.wait(5);
    await short;
    assert.equal(early, false);
    waits.wake();
    await long;
    assert.equal(early, true);
    waits.wake();
  });

  it("leave no timer behind once woken", async () => {
    const timers = new Set();
    const waits = createWaits((done) => { const id = {}; timers.add(id); return id; }, (id) => timers.delete(id));
    const both = Promise.all([waits.wait(1000), waits.wait(2000)]);
    assert.equal(timers.size, 2);
    waits.wake();
    await both;
    assert.equal(timers.size, 0);
  });
});

describe("the tries on one drive", () => {
  it("go one at a time, each drive on its own, past one that failed", async () => {
    const queue = createQueue();
    const log = [];
    const job = (name, ms, fail) => async () => {
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([
      queue("drive-a", job("a1", 20, true)),
      queue("drive-a", job("a2", 5)),
      queue("drive-b", job("b1", 5)),
    ]);
    assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled", "fulfilled"]);
    assert.ok(log.indexOf("end a1") < log.indexOf("start a2"));
    assert.ok(log.indexOf("start b1") < log.indexOf("end a1"));
  });
});

describe("the chat", () => {
  it("says a picture, video or file is loading, and only that it can't be opened when it can't", () => {
    assert.doesNotMatch(app, /could not be decrypted|Could not decrypt this attachment/);
    const inline = between("function hydrateEncryptedMedia(", "// Unencrypted attachments");
    assert.match(inline, /const kind = el\.tagName === "VIDEO" \? "video" : "picture";/);
    assert.match(inline, /attachmentNote\(`Loading the \$\{kind\}…`\)/);
    assert.match(inline, /note\.textContent = `This \$\{kind\} can't be opened`/);
    const large = between("function expandLargeMedia(", "\n}\n");
    assert.match(large, /cardNote\(wrap, `Loading the \$\{kind\}…`\)/);
    assert.match(large, /note\.textContent = `This \$\{kind\} can't be opened`/);
    const file = between("function openFileAttachment(", "\n}\n");
    assert.match(file, /cardNote\(wrap, "Loading the file…"\)/);
    assert.match(file, /note\.textContent = "This file can't be opened"/);
  });

  it("asks again at once when someone comes online", () => {
    const status = between('es.addEventListener("peer-status"', "\n  });");
    assert.match(status, /if \(isOnline\) \{[^}]*attachmentWaits\.wake\(\);/);
  });

  it("keeps the drive's own answer apart from a file that does not open", () => {
    const resolve = between("function resolveDecryptedUrl(", "\n}\n");
    assert.match(resolve, /const resp = checkAttachmentResponse\(await fetch\(url\)\);/);
  });
});
