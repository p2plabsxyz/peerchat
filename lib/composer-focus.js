// When the message box may take the focus. Never from a field someone is
// typing in, such as the emoji search or a search box: a chat's refresh asks
// for the message box every two seconds after the chat opens, and took the
// focus away mid-word.
const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

export function isTextField(el) {
  if (!el || typeof el !== "object") return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && TEXT_INPUT_TYPES.has(String(el.type || "text").toLowerCase());
}

// active: what has the focus now. input: the message box.
export function mayFocusComposer({ active, input, modalOpen }) {
  if (!input || input.disabled || modalOpen) return false;
  return active === input || !isTextField(active);
}
