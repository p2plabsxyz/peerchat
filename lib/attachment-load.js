import { UnreadableAttachment } from "./attachment-crypto.js";

// An attachment whose data hasn't arrived yet, as while its sender is away, is
// asked for again, later each time, while the chat shows it. Only one that
// arrived and does not open has failed.
export const RETRY_DELAYS_MS = [3000, 6000, 12000, 30000, 60000];

// Not found, timed out, too many asked at once, or the drive busy or away.
export function arrivesLater(status) {
  return status === 404 || status === 408 || status === 429 || status >= 500;
}

export function checkAttachmentResponse(resp) {
  if (resp.ok) return resp;
  if (arrivesLater(resp.status)) throw new Error(`HTTP ${resp.status}`);
  throw new UnreadableAttachment(`HTTP ${resp.status}`);
}

/** Waits that a change, such as a device coming online, ends early. */
export function createWaits(setTimer = setTimeout, clearTimer = clearTimeout) {
  const waiting = new Set();
  return {
    wait(ms) {
      return new Promise((resolve) => {
        const done = () => {
          clearTimer(timer);
          waiting.delete(done);
          resolve();
        };
        const timer = setTimer(done, ms);
        waiting.add(done);
      });
    },
    wake() {
      for (const done of [...waiting]) done();
    },
  };
}

/** Runs one at a time for each key, each once the one before it settled. */
export function createQueue() {
  const tails = new Map();
  return (key, run) => {
    const result = (tails.get(key) || Promise.resolve()).then(run);
    const tail = result.catch(() => {});
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

// Later tries go through `retry`, so a drive nobody has is looked for once at
// a time. Null once not shown; rejects only when it arrived and does not open.
export async function whenArrived(load, { shown, wait, retry = (run) => run(), delays = RETRY_DELAYS_MS }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await (attempt ? retry(load) : load());
    } catch (error) {
      if (error instanceof UnreadableAttachment) throw error;
    }
    if (!shown()) return null;
    await wait(delays[Math.min(attempt, delays.length - 1)]);
    if (!shown()) return null;
  }
}
