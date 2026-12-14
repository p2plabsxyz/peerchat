// Finds the words of the word lists in a message, in any language.
//
// Text and lists go through the same steps first, so a word is found however
// it was typed: NFKC (full-width and other stand-in letters become plain
// ones), lower case, invisible characters dropped, and look-alike letters
// made one: a Cyrillic or Greek letter inside a Latin word, Arabic, Persian
// and Urdu letter forms and vowel marks, Russian yo, German sharp s, the dot
// and moon sign of Hindi and the dot under Indian letters, Japanese katakana.
//
// Languages written with spaces match whole words: a listed word is found
// where it stands as a word of its own. A line with spaces is a phrase: its
// words, one after another. Chinese, Japanese, Korean and Thai run words
// together, so their terms are found anywhere in a run of those scripts.
//
// Mirror of backend/peerchat/word-match.mjs in peersky-mobile. Keep them in
// step: both apps must find the same words.

const RUN_ON = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Thai}";
const RUN_ON_RE = new RegExp(`[${RUN_ON}]+`, "gu");
const HAS_RUN_ON_RE = new RegExp(`[${RUN_ON}]`, "u");
const ONLY_RUN_ON_RE = new RegExp(`^[${RUN_ON}]+$`, "u");
const WORD_RE = new RegExp(`(?:(?![${RUN_ON}])[\\p{L}\\p{M}\\p{N}'])+`, "gu");
const LETTER_RE = /\p{L}/gu;
const SPACE_RE = /\s/u;
const LATIN_RE = /\p{Script=Latin}/u;
const CYRILLIC_OR_GREEK_RE = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
const MIN_RUN_ON_LETTERS = 2;

// Characters that show nothing: soft hyphen, zero-width spaces and joiners,
// direction marks, variation selectors, fillers, the byte order mark.
const INVISIBLE_RE = /\p{Default_Ignorable_Code_Point}/gu;
const APOSTROPHE_RE = /[\u2018\u2019\u02BC\u0060\u00B4]/g;
// Arabic vowel marks and the stretching line, the dot under letters of Indian
// scripts, and the dot a Turkish capital I leaves after lower case.
const MARKS_RE = /(?=\p{scx=Arabic})\p{Mn}|\u0640|\u093C|\u09BC|\u0A3C|\u0ABC|(?<=i)\u0307/gu;
const ONE_FORM = new Map([
  // Arabic, Persian and Urdu letters written more than one way.
  ["\u0622", "\u0627"], ["\u0623", "\u0627"], ["\u0625", "\u0627"], ["\u0671", "\u0627"],
  ["\u0649", "\u064A"], ["\u06CC", "\u064A"], ["\u06D2", "\u064A"], ["\u0626", "\u064A"],
  ["\u06A9", "\u0643"], ["\u06C1", "\u0647"], ["\u06BE", "\u0647"], ["\u06D5", "\u0647"],
  ["\u0629", "\u0647"], ["\u0624", "\u0648"],
  ["\u0451", "\u0435"], // Russian yo
  ["\u00DF", "ss"], // German sharp s
  ["\u0901", "\u0902"], // Hindi moon sign and dot
]);
const ONE_FORM_RE = new RegExp([...ONE_FORM.keys()].join("|"), "g");
const KATAKANA_RE = /[\u30A1-\u30F6]/g;

// Cyrillic and Greek letters that look like Latin ones. Folded only inside a
// word that has Latin letters as well, so Russian and Greek words stay as
// they are.
const LATIN_LOOK_ALIKES = new Map([
  ["\u0430", "a"], ["\u0432", "b"], ["\u0435", "e"], ["\u043A", "k"], ["\u043C", "m"],
  ["\u043D", "h"], ["\u043E", "o"], ["\u0440", "p"], ["\u0441", "c"], ["\u0442", "t"],
  ["\u0443", "y"], ["\u0445", "x"], ["\u0455", "s"], ["\u0456", "i"], ["\u0458", "j"],
  ["\u0501", "d"], ["\u04CF", "l"], ["\u04AF", "y"], ["\u04BB", "h"], ["\u051B", "q"],
  ["\u051D", "w"], ["\u03B1", "a"], ["\u03B2", "b"], ["\u03B5", "e"], ["\u03B9", "i"],
  ["\u03BA", "k"], ["\u03BD", "v"], ["\u03BF", "o"], ["\u03C1", "p"], ["\u03C4", "t"],
  ["\u03C5", "u"], ["\u03C7", "x"],
]);

/** Text in the one form both the lists and messages are compared in. */
export function normalizeForMatch(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .normalize("NFKC")
    .replace(INVISIBLE_RE, "")
    .replace(APOSTROPHE_RE, "'")
    .toLowerCase()
    .replace(MARKS_RE, "")
    .replace(ONE_FORM_RE, (ch) => ONE_FORM.get(ch))
    .replace(KATAKANA_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function foldLookAlikes(word) {
  if (!LATIN_RE.test(word) || !CYRILLIC_OR_GREEK_RE.test(word)) return word;
  let out = "";
  for (const ch of word) out += LATIN_LOOK_ALIKES.get(ch) || ch;
  return out;
}

function wordsOf(normalized) {
  return (normalized.match(WORD_RE) || []).map(foldLookAlikes);
}

/** The entries of a word list file: one a line, and # starts a comment. */
export function parseWordList(text) {
  const entries = [];
  if (typeof text !== "string") return entries;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (line) entries.push(line);
  }
  return entries;
}

/**
 * Finds these entries in text. An entry is a word, or a phrase when it has
 * spaces, or a term in Chinese, Japanese, Korean or Thai.
 */
export function createWordMatcher(entries) {
  const seen = new Set();
  const words = new Set();
  const phrases = new Map();
  const runOn = new Map();
  for (const entry of entries || []) {
    const normalized = normalizeForMatch(String(entry)).trim();
    if (!normalized || seen.has(normalized)) continue;
    if (ONLY_RUN_ON_RE.test(normalized)) {
      if ((normalized.match(LETTER_RE) || []).length < MIN_RUN_ON_LETTERS) continue;
      addTo(runOn, normalized[0], normalized);
    } else if (HAS_RUN_ON_RE.test(normalized)) {
      continue;
    } else {
      const parts = wordsOf(normalized);
      if (parts.length === 1 && parts[0] === normalized) words.add(normalized);
      else if (parts.length > 1 && SPACE_RE.test(normalized)) addTo(phrases, parts[0], parts);
      else continue;
    }
    seen.add(normalized);
  }

  function wordListed(word) {
    if (words.has(word)) return true;
    // "fuck's", "l'enculé": the parts on either side of an apostrophe.
    return word.includes("'") && word.split("'").some((part) => part !== "" && words.has(part));
  }

  function phraseAt(list, index) {
    const candidates = phrases.get(list[index]);
    return Boolean(candidates) && candidates.some((phrase) => phrase.length <= list.length - index &&
      phrase.every((part, offset) => list[index + offset] === part));
  }

  function runOnListed(run) {
    for (let index = 0; index < run.length; index++) {
      const candidates = runOn.get(run[index]);
      if (candidates && candidates.some((term) => run.startsWith(term, index))) return true;
    }
    return false;
  }

  return {
    size: seen.size,
    test(text) {
      const normalized = normalizeForMatch(text);
      if (!normalized) return false;
      const list = wordsOf(normalized);
      for (let index = 0; index < list.length; index++) {
        if (wordListed(list[index]) || phraseAt(list, index)) return true;
      }
      if (runOn.size === 0) return false;
      return (normalized.match(RUN_ON_RE) || []).some(runOnListed);
    },
  };
}

function addTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
