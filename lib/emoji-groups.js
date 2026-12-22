// The picker's groups, in Unicode's order. emojilib keeps that order up to
// Unicode 13 and puts newer emoji after the flags, so those name their group.
export const EMOJI_GROUPS = [
  {
    name: "Smileys & emotion", icon: "😀", first: "😀",
    newer: "🥲 🥸 😶‍🌫️ 😮‍💨 😵‍💫 ❤️‍🔥 ❤️‍🩹 🫠 🫢 🫣 🫡 🫥 🫤 🥹 🫨 🩷 🩵 🩶 🙂‍↔️ 🙂‍↕️ 🫩",
  },
  {
    name: "People & body", icon: "👋", first: "👋",
    newer: "🤌 🫀 🫁 🥷 🤵‍♂️ 🤵‍♀️ 👰‍♂️ 👰‍♀️ 👩‍🍼 👨‍🍼 🧑‍🍼 🧑‍🎄 🫂 🧔‍♂️ 🧔‍♀️ 🫱 🫲 🫳 🫴 🫰 🫵 🫶 🫦 🫅 🫃 🫄 🧌 🫷 🫸 🚶‍➡️ 🚶‍♀️‍➡️ 🚶‍♂️‍➡️ 🧎‍➡️ 🧎‍♀️‍➡️ 🧎‍♂️‍➡️ 🧑‍🦯‍➡️ 👨‍🦯‍➡️ 👩‍🦯‍➡️ 🧑‍🦼‍➡️ 👨‍🦼‍➡️ 👩‍🦼‍➡️ 🧑‍🦽‍➡️ 👨‍🦽‍➡️ 👩‍🦽‍➡️ 🏃‍➡️ 🏃‍♀️‍➡️ 🏃‍♂️‍➡️ 🧑‍🧑‍🧒 🧑‍🧑‍🧒‍🧒 🧑‍🧒 🧑‍🧒‍🧒 🫆",
  },
  {
    name: "Animals & nature", icon: "🐶", first: "🐵",
    newer: "🐈‍⬛ 🦬 🦣 🦫 🐻‍❄️ 🦤 🪶 🦭 🪲 🪳 🪰 🪱 🪴 🪸 🪷 🪹 🪺 🫎 🫏 🪽 🐦‍⬛ 🪿 🪼 🪻 🐦‍🔥 🪾",
  },
  {
    name: "Food & drink", icon: "🍎", first: "🍇",
    newer: "🫐 🫒 🫑 🫓 🫔 🫕 🫖 🧋 🫘 🫗 🫙 🫚 🫛 🍋‍🟩 🍄‍🟫 🫜",
  },
  {
    name: "Travel & places", icon: "✈️", first: "🌍",
    newer: "🪨 🪵 🛖 🛻 🛼 🛝 🛞 🛟",
  },
  {
    name: "Activities", icon: "⚽", first: "🎃",
    newer: "🪄 🪅 🪆 🪡 🪢 🪬 🪩",
  },
  {
    name: "Objects", icon: "💡", first: "👓",
    newer: "🩴 🪖 🪗 🪘 🪙 🪃 🪚 🪛 🪝 🪜 🛗 🪞 🪟 🪠 🪤 🪣 🪥 🪦 🪧 🪫 🩼 🩻 🫧 🪪 🪭 🪮 🪇 🪈 ⛓️‍💥 🪉 🪏 🫟",
  },
  {
    name: "Symbols", icon: "🔣", first: "🏧",
    newer: "⚧️ 🟰 🪯 🛜",
  },
  {
    name: "Flags", icon: "🏁", first: "🏁",
    newer: "🏳️‍⚧️",
  },
];

const GROUP_STARTS = new Map(EMOJI_GROUPS.map((group, index) => [group.first, index]));
const NEWER_GROUP = new Map(EMOJI_GROUPS.flatMap((group, index) => group.newer.split(" ").map((emoji) => [emoji, index])));

/** The emoji of a keyword list (emoji to keywords), by group, in order. */
export function groupEmoji(keywords) {
  const groups = EMOJI_GROUPS.map(({ name, icon }) => ({ name, icon, emoji: [] }));
  let at = 0;
  for (const emoji of Object.keys(keywords || {})) {
    if (GROUP_STARTS.has(emoji)) at = GROUP_STARTS.get(emoji);
    groups[NEWER_GROUP.get(emoji) ?? at].emoji.push(emoji);
  }
  return groups.filter((group) => group.emoji.length);
}

/** The emoji with a keyword that holds the words searched for, those named so first. */
export function findEmoji(keywords, query) {
  const words = String(query || "").trim().toLowerCase();
  const all = Object.keys(keywords || {});
  if (!words) return all;
  const named = [];
  const other = [];
  for (const emoji of all) {
    const list = keywords[emoji];
    if (!Array.isArray(list)) continue;
    const said = list.map((keyword) => (typeof keyword === "string" ? keyword.toLowerCase().replaceAll("_", " ") : ""));
    if (said[0]?.startsWith(words)) named.push(emoji);
    else if (said.some((keyword) => keyword.includes(words))) other.push(emoji);
  }
  return [...named, ...other];
}
