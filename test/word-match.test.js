// The word lists in many languages, and how their terms are found. The same
// cases are in peersky-mobile's test/protocol/peerchat-word-match.test.mjs:
// both apps must find the same words.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

import { createWordMatcher, normalizeForMatch, parseWordList } from "../lib/word-match.js";
import { checkContent, getBadWords, initBadWords, resetAll } from "../moderation.js";

// Rude or explicit messages, by language. Each one must be blocked.
const BLOCKED = {
  en: ["you are a fuck", "for fuck's sake", "ＦＵＣＫ", "f\u200Buck", "f\u03C5ck", "fu\u0441k", "SHIT"],
  es: ["eres un hijo de puta", "¡Qué gilipollas!", "chinga tu madre", "pendejo"],
  fr: ["espèce de connard", "fils de pute", "nique ta mère"],
  pt: ["vai tomar no cu", "filho da puta", "vai-te foder"],
  it: ["vaffanculo", "sei una testa di cazzo"],
  de: ["du Arschloch", "Hurensohn", "SCHEISSE", "Scheiße"],
  nl: ["klootzak", "vuile rothoer"],
  pl: ["kurwa", "ty skurwysynu skurwysyn"],
  tr: ["siktir git", "orospu", "AMCIK", "amcık"],
  ru: ["иди на хуй", "блядь", "ёб твою мать", "еб твою мать"],
  uk: ["пиздець", "ти сука"],
  ar: ["كس أمك", "يا ابن الكلب", "شرموطة", "كُسْ أُمَّك"],
  fa: ["کسکش", "کیر"],
  ur: ["حرام زادہ", "رنڈی"],
  hi: ["मादरचोद", "गाँड", "behen chod", "chutiya"],
  bn: ["খানকী", "বানচোদ"],
  mr: ["भोसडा", "झवाड्या"],
  ta: ["தேவிடியா", "புண்டை"],
  te: ["లంజ", "దెంగు"],
  gu: ["માદરચોદ", "ભોસડો"],
  pa: ["ਮਾਦਰਚੋਦ", "ਭੈਣ ਚੋਦ"],
  id: ["kontol", "dasar bangsat"],
  jv: ["jancok", "jancuk"],
  vi: ["địt mẹ mày", "đồ con hoang", "lồn"],
  sw: ["kutomba", "mwanaharamu"],
  ha: ["shege", "durin uwa"],
  fil: ["putang ina mo", "tangina"],
  zh: ["操你妈", "他妈的", "傻逼"],
  "zh-Hant": ["幹你娘", "王八蛋"],
  ja: ["オナニー", "おなにー", "まんこ"],
  ko: ["씨발", "개새끼"],
  th: ["เย็ดแม่", "ควย"],
};

// Everyday sentences, many with a word that means something rude in another
// language or holds a listed word inside it. None may be blocked.
const ALLOWED = {
  en: [
    "I'm running late, see you at the courts.",
    "She graduated summa cum laude. Love you lots xxx",
    "Dick's dog is cute and the garden hoes are in the shed.",
    "Scunthorpe assassins passed the class in Essex with a cocktail.",
  ],
  es: ["El gato negro duerme junto a la concha en la playa.", "Voy con mi madre al mercado."],
  fr: ["Je suis en retard, il est tard. Chut !", "Mon chat et sa chatte dorment. Un baiser pour toi."],
  pt: ["Fica aqui comigo, vou comer pão.", "O veado correu na floresta."],
  it: ["La regina mangia il pesce con le palle di Natale.", "La guerra di Troia è famosa."],
  de: ["Bitte gib mir das Buch. Er ist zu dick.", "Mein Abo läuft ab und ich hebe die Kiste."],
  nl: ["Je kunt de munt niet vinden en ik heb honger.", "Een hoes voor mijn telefoon."],
  pl: ["Te chude ręce są zimne.", "Na śniadanie zjadłem jajko."],
  tr: ["Sık sık buraya geliyorum ve çok sıkı çalışıyorum.", "Kumda oynadık, sıkıntı yok."],
  ru: ["Привет, как дела?", "Сук дерева сломался. Какая разница?"],
  uk: ["Ми слухали гімн. Слова гімну красиві.", "Член родини прийшов додому."],
  ar: ["من فضلك فك هذا الرمز.", "الكون جميل. كوني قوية يا أختي."],
  fa: ["هیچ کس اینجا نیست.", "بز در کوه است."],
  ur: ["یہ کون ہے؟", "میں نے کس سے بات کی؟"],
  hi: ["मैं आज घर जा रहा हूँ।", "उसने चौरासी लाख योनि की बात की।"],
  bn: ["আমার বাড়ি অনেক দূরে।", "দাম বাড়া উচিত না। ফলের বিচি ফেলে দাও।"],
  mr: ["मी आज घरी जात आहे.", "तो खूप हुशार आहे."],
  ta: ["நான் அவருடன் ஒத்துப்போகிறேன்.", "இது ஒத்த கருத்து."],
  te: ["నేను ఇంటికి వెళ్తున్నాను.", "ఆమె మాల వేసుకుంది."],
  gu: ["તે ગાંડો છે, પણ સારો છે.", "મને મુઠીયા ભાવે છે."],
  pa: ["ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ?", "ਮੇਰੀ ਭੈਣ ਦਾ ਯਾਰ ਚੰਗਾ ਹੈ।"],
  id: ["Ayo dong, aku suka makan durian.", "Suara kamu bagus. Banci penduduk tahun ini."],
  jv: ["Aku arep mangan sega.", "Sugeng enjing."],
  vi: ["Tôi có năm mươi nghìn đồng.", "Chúng tôi sản xuất tinh bột và chăm sóc lọ hoa."],
  sw: ["Wiki ijayo tutakula matunda.", "Ninaishi Malaya."],
  ha: ["Ina kwana? Lafiya lau.", "Na gode sosai."],
  fil: ["Magandang umaga po.", "Salamat sa tulong mo."],
  zh: ["我妈比我高。体操比赛很精彩。", "这本手册那么厚。今天是妈妈的生日。"],
  "zh-Hant": ["我媽比我高。體操比賽很精彩。", "這塊破麻布很舊。"],
  ja: ["ファックスを送ります。昨日パチンコに行った。", "グレイプロファイルを使う。ぶっかけうどんが好き。"],
  ko: ["어제는 잠을 자지 못했다.", "영화를 보지 않았다. 애자일 개발을 한다."],
  th: ["แม่งานมาแล้ว สัดส่วนดี", "บังเหียนม้า ขี้เล่นมาก ไปสตูดิโอ"],
};

const GROUP = { abuseFilter: true, nsfwFilter: true, adultDomainFilter: true };

describe("word matching", () => {
  it("finds whole words only, however they are typed", () => {
    const matcher = createWordMatcher(["fuck", "scheiße"]);
    assert.equal(matcher.test("what the FUCK"), true);
    assert.equal(matcher.test("ｆｕｃｋ"), true);
    assert.equal(matcher.test("f\u00ADu\u200Dck"), true);
    assert.equal(matcher.test("fu\u0441k"), true);
    assert.equal(matcher.test("SCHEISSE"), true);
    const everyday = createWordMatcher(["ass", "hell"]);
    assert.equal(everyday.test("you ass, what the hell"), true);
    assert.equal(everyday.test("a class to assess, then hello from the shell"), false);
    assert.equal(matcher.test(""), false);
    assert.equal(matcher.test(null), false);
  });

  it("finds the parts of a word on either side of an apostrophe", () => {
    const matcher = createWordMatcher(["fuck", "enculé"]);
    assert.equal(matcher.test("fuck's sake"), true);
    assert.equal(matcher.test("l\u2019enculé"), true);
    assert.equal(matcher.test("can't won't"), false);
  });

  it("finds a phrase as its words in order", () => {
    const matcher = createWordMatcher(["hijo de puta"]);
    assert.equal(matcher.test("eres un Hijo de Puta!"), true);
    assert.equal(matcher.test("hijo-de-puta"), true);
    assert.equal(matcher.test("hijo de"), false);
  });

  it("finds terms inside runs of Chinese, Japanese, Korean and Thai", () => {
    const matcher = createWordMatcher(["操你妈", "オナニー", "씨발", "เย็ด"]);
    assert.equal(matcher.test("我操你妈的"), true);
    assert.equal(matcher.test("おなにーする"), true, "katakana and hiragana are one");
    assert.equal(matcher.test("씨발놈아"), true);
    assert.equal(matcher.test("เย็ดแม่"), true);
    assert.equal(matcher.test("我们去体操"), false);
  });

  it("makes letter forms of one language one", () => {
    assert.equal(normalizeForMatch("كُسْ أُمَّك"), "كس امك");
    assert.equal(normalizeForMatch("کیر"), normalizeForMatch("كير"));
    assert.equal(normalizeForMatch("गाँड"), normalizeForMatch("गांड"));
    assert.equal(normalizeForMatch("ёб"), "еб");
    assert.equal(normalizeForMatch("İstanbul"), "istanbul");
    assert.equal(normalizeForMatch("sık"), "sık", "Turkish dotless i stays apart from i");
  });

  it("reads list files: one term a line, # starts a note", () => {
    assert.deepEqual(parseWordList("# notes\nfoo\n\n  bar baz  # more\r\n#\n"), ["foo", "bar baz"]);
    assert.deepEqual(parseWordList(null), []);
  });

});

describe("word lists in many languages", () => {
  before(async () => {
    resetAll();
    await initBadWords();
  });

  it("loads English and the lists for more languages", () => {
    const words = getBadWords();
    assert.ok(words.size > 2500, `only ${words.size} terms`);
    for (const term of ["fuck", "hijo de puta", "操你妈", "씨발", "মাদারচোদ", "kontol"]) {
      assert.equal(words.has(term), true, term);
    }
  });

  for (const [language, messages] of Object.entries(BLOCKED)) {
    it(`blocks rude messages in ${language}`, () => {
      for (const text of messages) {
        assert.equal(checkContent(text, GROUP).flagged, true, text);
      }
    });
  }

  for (const [language, messages] of Object.entries(ALLOWED)) {
    it(`lets everyday ${language} through`, () => {
      for (const text of messages) {
        assert.deepEqual(checkContent(text, GROUP), { flagged: false, reason: "" }, text);
      }
    });
  }

  it("keeps out of direct messages and groups with the word list off", () => {
    for (const text of ["操你妈", "hijo de puta", "کسکش"]) {
      assert.equal(checkContent(text, { ...GROUP, directMessage: true }).flagged, false, text);
      assert.equal(checkContent(text, { ...GROUP, nsfwFilter: false }).flagged, false, text);
    }
  });
});
