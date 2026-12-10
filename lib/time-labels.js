// Times beside messages and chats read "now", "5m" or "2h", so they go stale
// while the page stays open: a message said "now" for days. These say what a
// time reads and when it next reads differently, so the page can put each one
// right as it changes, without drawing the chat again.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

// While the page is on screen it looks at least this often, which also puts
// the times right soon after a computer wakes from sleep.
export const TIME_REFRESH_MAX_MS = MINUTE;
// While it is hidden nobody sees them, and showing it again puts them right.
export const TIME_REFRESH_IDLE_MS = HOUR;
const TIME_REFRESH_MIN_MS = 1000;
// A timer can fire a moment early, when the time still reads the old way.
const TIME_REFRESH_SLACK_MS = 100;

export function formatTime(ts, now = Date.now()) {
  const d = Math.floor((now - ts) / 1000);
  if (d < 60) return "now";
  if (d < 3600) return Math.floor(d / 60) + "m";
  if (d < 86400) return Math.floor(d / 3600) + "h";
  if (d < 604800) return Math.floor(d / 86400) + "d";
  const dt = new Date(ts);
  return dt.toLocaleDateString([], { month: "short", day: "numeric" });
}

// How long until formatTime(ts) reads differently. A date never changes.
export function nextTimeChangeMs(ts, now = Date.now()) {
  const age = now - ts;
  if (!Number.isFinite(age)) return Infinity;
  if (age < MINUTE) return MINUTE - age;
  const step = age < HOUR ? MINUTE : age < DAY ? HOUR : age < WEEK ? DAY : 0;
  return step ? (Math.floor(age / step) + 1) * step - age : Infinity;
}

// How long to wait before looking at the times again.
export function refreshDelay(nextChangeMs, onScreen) {
  if (!onScreen) return TIME_REFRESH_IDLE_MS;
  const due = Number.isFinite(nextChangeMs) ? nextChangeMs + TIME_REFRESH_SLACK_MS : Infinity;
  return Math.min(TIME_REFRESH_MAX_MS, Math.max(TIME_REFRESH_MIN_MS, due));
}

// refresh() puts the times right and says how long until the next one
// changes. run() does it now, for a page shown again, and sets the next one.
export function createTimeRefresher({ refresh, onScreen, timers = globalThis }) {
  let timer = null;
  const stop = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const run = () => {
    stop();
    let next = Infinity;
    try {
      next = refresh();
    } finally {
      timer = timers.setTimeout(run, refreshDelay(next, onScreen()));
    }
  };
  return { run, stop };
}
