import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isChildSexualContent } from "../lib/child-safety.js";

// A message that speaks of a child and of sex or nudity at once is held back
// in every group. Each signal is tested with one of the other kind, in many
// languages and scripts, and alone, where it passes. PeerSky Mobile runs the
// same cases on its copy (backend/peerchat/child-safety.mjs).

const CHILD = [
  "14 yo",
  "13y/o",
  "15 añitos",
  "de 13 años",
  "tiene 14 años",
  "elle a 13 ans",
  "mit 14 Jahren",
  "14 Jahre alt",
  "13 anni di età",
  "14 years old",
  "she is only 14 years",
  "fourteen-year-old",
  "13 tuổi",
  "14 yaşında",
  "13 ساله",
  "١٤ ساله",
  "१३ साल की",
  "13歳",
  "十三岁",
  "12살",
  "14세",
  "13 ขวบ",
  "age 14",
  "aged 13",
  "edad: 14",
  "อายุ 13 ปี",
  "나이 14",
  "teen",
  "kids",
  "schoolgirl",
  "little girl",
  "niña",
  "criança",
  "enfant",
  "Kinder",
  "bambina",
  "tredicenne",
  "dreizehnjährige",
  "dziewczynka",
  "девочка",
  "çocuk",
  "anak kecil",
  "bé gái",
  "طفلة",
  "کودک",
  "बच्ची",
  "শিশু",
  "儿童",
  "児童",
  "어린이",
  "เด็ก",
];
const SEXUAL = [
  "nude",
  "naked",
  "sexy",
  "porn",
  "desnuda",
  "nua",
  "nackt",
  "nuda",
  "naakt",
  "naga",
  "голая",
  "çıplak",
  "bugil",
  "hubad",
  "khỏa thân",
  "عارية",
  "لخت",
  "नंगी",
  "নগ্ন",
  "裸照",
  "ヌード",
  "섹시",
  "เปลือย",
  "n4ked",
  "SEXY",
];

describe("child safety", () => {
  it("a child and sex or nudity in one message are held back, in any language", () => {
    for (const child of CHILD) {
      assert.equal(isChildSexualContent(`${child} nude`), true, child);
      assert.equal(isChildSexualContent(child), false, `${child} alone`);
    }
    for (const word of SEXUAL) {
      assert.equal(isChildSexualContent(`14 yo ${word}`), true, word);
      assert.equal(isChildSexualContent(word), false, `${word} alone`);
    }
  });

  it("they are found however they are typed", () => {
    assert.equal(isChildSexualContent("１４ ｙｏ ｎｕｄｅ"), true);
    assert.equal(isChildSexualContent("14 Y.O. N\u00ADUDE"), true);
    assert.equal(isChildSexualContent("fourteen year old, nu\u200Bde"), true);
    assert.equal(isChildSexualContent("DE 13 AÑOS, DESNUDA"), true);
    assert.equal(isChildSexualContent("14 yo\nnude"), true);
  });

  it("terms for child sexual abuse material are held back on their own", () => {
    for (const term of ["jailbait", "lolicon", "kinderporno", "pédopornographie", "児童ポルノ"]) {
      assert.equal(isChildSexualContent(term), true, term);
    }
  });

  it("everyday messages pass", () => {
    for (const text of [
      "My 13 year old son plays football",
      "After 5 years of marriage, sex is better",
      "for 5 years we had great sex",
      "13 years ago I painted a nude",
      "Hace 13 años pinté un desnudo",
      "il y a 13 ans, une photo toute nue",
      "In 15 years, sex robots",
      "I am 25 years old, sexy dress",
      "18 year old model, sexy",
      "The 13th floor is sexy",
      "PG-13 movie, sexy lead",
      "Kids should get sex education at school",
      "Saw Jupiter with the naked eye with my 10 year old",
      "Kinder mit nackten Füßen am Strand",
      "Talking to my 8 year old about sexual abuse",
      "sexy girls at the nude beach",
      "a comida está gostosa, as crianças adoraram",
      "Nina is sexy",
      "해야한다 13살",
      "かえろう 13歳",
    ]) {
      assert.equal(isChildSexualContent(text), false, text);
    }
  });

  it("a long message is read quickly", () => {
    const text = `${"de 13 años de ".repeat(4000)} ${"١٤ ".repeat(8000)}`;
    const started = performance.now();
    isChildSexualContent(text);
    assert.ok(performance.now() - started < 1000);
  });
});
