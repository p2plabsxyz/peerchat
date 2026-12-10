// Times like "now" and "5m" change on their own while the chat stays open. A
// message used to say "now" for days, until the page was loaded again.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createTimeRefresher,
  formatTime,
  nextTimeChangeMs,
  refreshDelay,
  TIME_REFRESH_IDLE_MS,
  TIME_REFRESH_MAX_MS,
} from "../lib/time-labels.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

const NOW = new Date(2026, 10, 20, 12, 0).getTime();
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("message times", () => {
  it("read now, minutes, hours, days, then a date", () => {
    assert.equal(formatTime(NOW, NOW), "now");
    assert.equal(formatTime(NOW - 59 * SEC, NOW), "now");
    assert.equal(formatTime(NOW - MIN, NOW), "1m");
    assert.equal(formatTime(NOW - 5 * MIN - 30 * SEC, NOW), "5m");
    assert.equal(formatTime(NOW - HOUR, NOW), "1h");
    assert.equal(formatTime(NOW - 2 * DAY, NOW), "2d");
    assert.doesNotMatch(formatTime(NOW - 8 * DAY, NOW), /^(now|\d+[mhd])$/);
    // A sender's clock a little ahead still reads now.
    assert.equal(formatTime(NOW + 30 * SEC, NOW), "now");
  });

  it("know when they next read differently", () => {
    assert.equal(nextTimeChangeMs(NOW, NOW), MIN);
    assert.equal(nextTimeChangeMs(NOW - 59 * SEC, NOW), SEC);
    assert.equal(nextTimeChangeMs(NOW - 90 * SEC, NOW), 30 * SEC);
    assert.equal(nextTimeChangeMs(NOW - HOUR + 1, NOW), 1);
    assert.equal(nextTimeChangeMs(NOW - HOUR, NOW), HOUR);
    assert.equal(nextTimeChangeMs(NOW - 25 * HOUR, NOW), 23 * HOUR);
    assert.equal(nextTimeChangeMs(NOW + 30 * SEC, NOW), 90 * SEC);
    assert.equal(nextTimeChangeMs(NOW - 8 * DAY, NOW), Infinity);
    assert.equal(nextTimeChangeMs(Number.NaN, NOW), Infinity);
  });

  it("read the same until that moment and differently at it", () => {
    for (const age of [0, 1, 59_999, MIN, 61 * SEC, 59 * MIN + 59 * SEC, HOUR, 3 * HOUR + 7, DAY - 1, DAY, 6 * DAY + 5]) {
      const ts = NOW - age;
      const next = nextTimeChangeMs(ts, NOW);
      assert.equal(formatTime(ts, NOW + next - 1), formatTime(ts, NOW), `age ${age}`);
      assert.notEqual(formatTime(ts, NOW + next), formatTime(ts, NOW), `age ${age}`);
    }
  });
});

describe("refreshing the times", () => {
  function fakeTimers() {
    const pending = new Map();
    let ids = 0;
    return {
      pending,
      setTimeout: (fn, ms) => { pending.set(++ids, { fn, ms }); return ids; },
      clearTimeout: (id) => { pending.delete(id); },
      fire() { const [[id, t]] = pending; pending.delete(id); t.fn(); },
    };
  }

  it("looks again when the next time changes, at least once a minute on screen, hourly hidden", () => {
    assert.equal(refreshDelay(30 * SEC, true), 30 * SEC + 100);
    assert.equal(refreshDelay(10, true), 1000);
    assert.equal(refreshDelay(HOUR, true), TIME_REFRESH_MAX_MS);
    assert.equal(refreshDelay(Infinity, true), TIME_REFRESH_MAX_MS);
    assert.equal(refreshDelay(30 * SEC, false), TIME_REFRESH_IDLE_MS);
  });

  it("keeps one timer, and runs at once when asked, as when the page shows again", () => {
    const timers = fakeTimers();
    let shown = true;
    let calls = 0;
    let next = 20 * SEC;
    const refresher = createTimeRefresher({ refresh: () => { calls++; return next; }, onScreen: () => shown, timers });
    refresher.run();
    assert.equal(calls, 1);
    assert.equal(timers.pending.size, 1);
    assert.equal([...timers.pending.values()][0].ms, 20 * SEC + 100);

    timers.fire();
    assert.equal(calls, 2);
    assert.equal(timers.pending.size, 1);

    shown = false;
    refresher.run();
    assert.equal(calls, 3);
    assert.equal(timers.pending.size, 1);
    assert.equal([...timers.pending.values()][0].ms, TIME_REFRESH_IDLE_MS);

    shown = true;
    next = Infinity;
    refresher.run();
    assert.equal(timers.pending.size, 1);
    assert.equal([...timers.pending.values()][0].ms, TIME_REFRESH_MAX_MS);

    refresher.stop();
    assert.equal(timers.pending.size, 0);
  });

  it("keeps going after a refresh that throws", () => {
    const timers = fakeTimers();
    const refresher = createTimeRefresher({ refresh: () => { throw new Error("boom"); }, onScreen: () => true, timers });
    assert.throws(() => refresher.run(), /boom/);
    assert.equal(timers.pending.size, 1);
  });

  it("marks every time the page shows with when it was, and puts only the words right", () => {
    assert.match(app, /time\.className = "msg-time";\s*time\.dataset\.time = el\.dataset\.ts;/);
    assert.match(app, /<span class="room-time"\$\{r\.lastMessage \? ` data-time="\$\{Number\(r\.lastMessage\.timestamp\) \|\| 0\}"` : ""\}>/);
    assert.match(app, /sep\.dataset\.time = String\(Number\(m\.timestamp\) \|\| 0\);\s*sep\.dataset\.timeKind = "day";/);
    assert.match(app, /data-time="\$\{Number\(hit\.timestamp\) \|\| 0\}" data-time-kind="found"/);

    const refresh = between("function refreshTimeLabels(", "\n}\n");
    assert.match(refresh, /document\.querySelectorAll\("\[data-time\]"\)/);
    assert.match(refresh, /if \(el\.textContent !== label\) el\.textContent = label;/);
    assert.doesNotMatch(refresh, /render|innerHTML|scroll/);
  });

  it("runs from the start, when the page shows again and when the window takes the focus", () => {
    assert.match(app, /const timeLabels = createTimeRefresher\(\{ refresh: refreshTimeLabels, onScreen: chatOnScreen \}\);\s*timeLabels\.run\(\);/);
    assert.match(app, /window\.addEventListener\("focus", \(\) => timeLabels\.run\(\)\);/);
    assert.match(between("function chatShownOrHidden(", "\n}\n"), /^function chatShownOrHidden\(event\) \{\s*timeLabels\.run\(\);/);
    assert.match(app, /document\.addEventListener\("visibilitychange", chatShownOrHidden\);/);
    assert.match(app, /document\.addEventListener\("peersky-tab-visibility", chatShownOrHidden\);/);
  });
});
