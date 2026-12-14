// The keyboard's way to a message's React, Reply and More. A message's bubble
// takes the focus, and the one row of buttons comes to it, as it comes to the
// message the pointer is over. These say what a screen reader calls a
// message, where the arrow keys go in its picker and menu, and when the
// pointer may take the row away.

// Who sent it and when, by the clock, so it never goes stale as "5m" does.
// The words of the message are read after it.
export function messageLabel(sender, ts, now = Date.now()) {
  const name = String(sender || "Someone");
  const when = new Date(Number(ts));
  if (!Number(ts) || Number.isNaN(when.getTime())) return name;
  const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = new Date(now);
  if (when.toDateString() === today.toDateString()) return `${name}, ${time}`;
  const date = when.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(when.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${name}, ${date}, ${time}`;
}

// Where an arrow key, Home or End goes among a picker's or menu's buttons,
// round the ends. -1 for any other key.
export function stepTo(count, at, key) {
  if (!count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown" || key === "ArrowRight") return at < 0 ? 0 : (at + 1) % count;
  if (key === "ArrowUp" || key === "ArrowLeft") return at < 0 ? count - 1 : (at - 1 + count) % count;
  return -1;
}

// The pointer may take the row to another message unless the keyboard is
// using it there: one of its buttons has the focus, which moving the row
// would drop, or the message holding it was reached by Tab.
export function rowStays({ active, row, holder, byKeyboard }) {
  if (!active || !row || !holder?.contains(active)) return false;
  return row.contains(active) || Boolean(byKeyboard);
}
