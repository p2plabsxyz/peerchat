import { findEmoji, groupEmoji } from "./emoji-groups.js";

// The keywords ship with PeerChat, so the picker works offline.
let keywordsLoading = null;
export function loadEmojiKeywords() {
  if (!keywordsLoading) {
    keywordsLoading = fetch(new URL("./emojilib-emoji-en-US.json", import.meta.url)).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
    keywordsLoading.catch(() => { keywordsLoading = null; });
  }
  return keywordsLoading;
}

const RECENT_KEY = "peerchat-recent-emojis";
const RECENT_MAX = 24;

export function recentEmojis() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(list) ? list.filter((emoji) => typeof emoji === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function rememberEmoji(emoji) {
  const list = [emoji, ...recentEmojis().filter((e) => e !== emoji)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch {}
}

function cells(list) {
  const grid = document.createElement("div");
  grid.className = "emoji-grid";
  for (const emoji of list) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-cell";
    b.textContent = emoji;
    grid.appendChild(b);
  }
  return grid;
}

// `pick` gets the emoji and whether it was picked by keyboard. Escape in the
// search calls `close`; `refresh` brings the recent ones up to date.
export function buildEmojiPicker(root, { keywords, pick, close, recent = recentEmojis }) {
  const search = document.createElement("input");
  search.type = "search";
  search.className = "emoji-search";
  search.placeholder = "Search emoji";
  search.setAttribute("aria-label", "Search emoji");
  search.autocomplete = "off";
  search.spellcheck = false;

  const tabs = document.createElement("div");
  tabs.className = "emoji-tabs";
  const body = document.createElement("div");
  body.className = "emoji-body";
  const groupList = document.createElement("div");
  const results = document.createElement("div");
  results.hidden = true;
  body.append(groupList, results);

  const groups = [{ name: "Recent", icon: "🕘", emoji: [] }, ...groupEmoji(keywords)];
  const shown = groups.map((group) => {
    const section = document.createElement("div");
    section.className = "emoji-section";
    const label = document.createElement("div");
    label.className = "emoji-section-label";
    label.textContent = group.name;
    section.append(label, cells(group.emoji));
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "emoji-tab";
    tab.textContent = group.icon;
    tab.title = group.name;
    tab.setAttribute("aria-label", group.name);
    tab.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      body.scrollTop = section.offsetTop;
    });
    tabs.appendChild(tab);
    groupList.appendChild(section);
    return { section, tab };
  });
  const [recentShown] = shown;

  function markTab() {
    const top = body.scrollTop + 1;
    let at = null;
    for (const entry of shown) {
      if (!entry.section.hidden && (!at || entry.section.offsetTop <= top)) at = entry;
    }
    for (const entry of shown) entry.tab.classList.toggle("active", entry === at);
  }

  function refresh() {
    const list = recent();
    recentShown.section.lastChild.replaceWith(cells(list));
    recentShown.section.hidden = !list.length;
    recentShown.tab.hidden = !list.length;
    markTab();
  }

  function render() {
    const query = search.value.trim();
    tabs.hidden = !!query;
    groupList.hidden = !!query;
    results.hidden = !query;
    if (!query) {
      markTab();
      return;
    }
    const found = findEmoji(keywords, query);
    if (found.length) {
      results.replaceChildren(cells(found));
    } else {
      const none = document.createElement("p");
      none.className = "emoji-none muted small";
      none.textContent = "No emoji found";
      results.replaceChildren(none);
    }
    body.scrollTop = 0;
  }

  body.addEventListener("click", (e) => {
    const cell = e.target.closest(".emoji-cell");
    if (!cell) return;
    e.preventDefault();
    e.stopPropagation();
    pick(cell.textContent, e.detail === 0);
  });
  body.addEventListener("scroll", markTab, { passive: true });
  search.addEventListener("input", render);
  search.addEventListener("click", (e) => e.stopPropagation());
  // In the message box's form, Enter would send the message: it picks the
  // first emoji found instead. Escape closes the picker before anything else.
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      (results.hidden ? groupList : results).querySelector(".emoji-cell")?.click();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  root.replaceChildren(search, tabs, body);
  refresh();
  return { refresh, focus: () => search.focus() };
}
