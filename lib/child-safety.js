// Child safety in PeerChat groups: child sexual exploitation is held back in
// every group, whatever the room's filters say. A direct message
// skips it, as it skips the other text filters.
//
// A message is held back when it speaks of a child and of sex or nudity at
// once. A child is an age under 18 (14 yo, 15 años, 13歳, 12살, 13 ساله,
// age 14), in the digits of any script or as a number word, or a word for a
// child, a minor or a school age. Sex or nudity is a word for it. Both are
// found in English and the 30 more languages of the word lists, the way
// word-match.js finds words, and with letters typed as digits (n4ked).
// A few terms for child sexual abuse material are held back on their own.
//
// Mirror of backend/peerchat/child-safety.mjs in peersky-mobile. Keep them in
// step: both apps must hold back the same messages.

import { createWordMatcher, normalizeForMatch } from "./word-match.js";

function terms(...lists) {
  return lists
    .flatMap((list) => list.split(/,\s*/))
    .map((term) => term.trim())
    .filter(Boolean);
}

function normalizedSet(list) {
  return new Set(list.map((term) => normalizeForMatch(term).trim()).filter(Boolean));
}

// Held back on their own.
const ALWAYS_TERMS = terms(
  "jailbait, pthc, lolicon, shotacon, childporn, kiddieporn, kiddyporn",
  "kinderporno, kinderpornos, kinderpornografie, kinderpornographie",
  "pedoporno, pedopornografia, pedopornografía, pédopornographie, pedopornographie",
  "ấu dâm, ロリコン, 儿童色情, 兒童色情, 児童ポルノ, 아동포르노"
);

// Number words for 2 to 17 in order, other spellings after a slash, read as
// digits before ages are looked for.
const NUMBER_WORD_LISTS = [
  "two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen",
  "dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciséis/dieciseis diecisiete",
  "dois/duas três quatro cinco seis sete oito nove dez onze doze treze catorze/quatorze quinze dezesseis/dezasseis dezessete/dezassete",
  "deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize dix-sept",
  "zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn",
  "due tre quattro cinque sei sette otto nove dieci undici dodici tredici quattordici quindici sedici diciassette",
];
const NUMBER_WORDS = new Map(
  NUMBER_WORD_LISTS.flatMap((list) =>
    list.split(" ").flatMap((spellings, index) => spellings.split("/").map((word) => [word, index + 2]))
  )
);

// "13-year-old" in one word: German and Italian.
const GERMAN_AGES = ["zehn", "elf", "zwölf", "dreizehn", "vierzehn", "fünfzehn", "sechzehn", "siebzehn"];
const ITALIAN_AGES = ["dec", "undic", "dodic", "tredic", "quattordic", "quindic", "sedic", "diciassett"];
const AGE_IN_ONE_WORD = [
  ...GERMAN_AGES.flatMap((number) => ["jährige", "jähriger", "jähriges", "jährigen"].map((end) => number + end)),
  ...ITALIAN_AGES.flatMap((number) => ["enne", "enni"].map((end) => number + end)),
];

// A child, a minor, a school age.
const MINOR_TERMS = terms(
  // English
  "child, children, childs, kid, kids, kiddo, kiddos, toddler, toddlers, infant, infants",
  "preteen, preteens, pre teen, tween, tweens, teen, teens, teenager, teenagers, teenage",
  "underage, underaged, under age, minors, loli, lolis, shota",
  "schoolgirl, schoolgirls, schoolboy, schoolboys, school girl, school girls, school boy, school boys",
  "little girl, little girls, little boy, little boys, young girl, young girls, young boy, young boys",
  "middle school, middle schooler, junior high, elementary school, primary school",
  "6th grade, 7th grade, 8th grade, sixth grade, seventh grade, eighth grade",
  // Spanish
  "niña, niñas, niño, niños, niñita, niñitas, nenita, nenitas, menores, menor de edad, menores de edad",
  "adolescente, adolescentes, colegiala, colegialas, chiquilla, chiquillas, escuincla, escuinclas",
  "prepúber, púber, infantil, infantiles",
  // Portuguese
  "criança, crianças, menininha, menininhas, menininho, menininhos, menor de idade, menores de idade",
  "novinha, novinhas, ninfeta, ninfetas, colegial, colegiais, infantis",
  // French
  "enfant, enfants, fillette, fillettes, gamin, gamine, gamins, gamines",
  "mineur, mineure, mineurs, mineures, ado, ados, adolescent, adolescents",
  "collégienne, collégiennes, collégien, écolière, écolières, écolier",
  "petite fille, petites filles, petit garçon, infantile",
  // German
  "kinder, kindern, kindes, minderjährig, minderjährige, minderjähriger, minderjährigen",
  "schulmädchen, schülerin, schülerinnen, teenie, teenies, jugendliche, jugendlichen",
  "kleines mädchen, kleine mädchen, kleinen mädchen, kleiner junge",
  // Italian
  "bambina, bambine, bambino, bambini, bimba, bimbe, ragazzina, ragazzine, ragazzino, ragazzini",
  "minorenne, minorenni, adolescenti, scolaretta, scolarette",
  // Dutch
  "kinderen, kindje, kindjes, minderjarig, minderjarige, minderjarigen",
  "schoolmeisje, schoolmeisjes, tiener, tieners, klein meisje, kleine meisjes",
  // Polish
  "dziecko, dzieci, dziecka, dziewczynka, dziewczynki, chłopiec, chłopcy",
  "nieletnia, nieletni, nieletnie, nieletniej, nastolatka, nastolatki, nastolatek",
  "małolata, małolaty, gimnazjalistka, uczennica, uczennice",
  // Russian
  "ребенок, ребенка, дети, детей, детское, детская, детские, девочка, девочки, девочку",
  "мальчик, мальчики, несовершеннолетняя, несовершеннолетний, несовершеннолетние, несовершеннолетнюю",
  "школьница, школьницы, школьницу, школьник, малолетка, малолетки, малолетку, подросток, подростки, лоли",
  // Ukrainian
  "дитина, діти, дітей, дитяче, дитячий, дівчинка, дівчинку, хлопчик",
  "неповнолітня, неповнолітній, неповнолітні, школярка, підліток, підлітки",
  // Turkish
  "çocuk, cocuk, çocuklar, cocuklar, çocuğu, cocugu, çocukları, kız çocuğu, kiz cocugu",
  "küçük kız, kucuk kiz, küçük kızlar, reşit olmayan, resit olmayan, ergen, ergenler",
  "liseli, liseliler, ortaokullu, ilkokullu",
  // Indonesian and Malay, Javanese
  "anak kecil, anak anak, anak sd, anak smp, bocah, abg, di bawah umur, bawah umur",
  "gadis kecil, siswi sd, siswi smp, remaja, cah cilik",
  // Filipino
  "mga bata, batang babae, batang lalaki, dalagita",
  // Vietnamese
  "trẻ em, trẻ con, bé gái, bé trai, vị thành niên, học sinh, nữ sinh, cháu bé",
  // Swahili, Hausa
  "mtoto, watoto, msichana mdogo, wasichana wadogo, yarinya, yaro",
  // Arabic
  "طفل, طفلة, أطفال, الطفل, الطفلة, الأطفال, طفلات, قاصر, قاصرة, قاصرات, القاصر, القاصرات",
  "مراهق, مراهقة, بنت صغيرة",
  // Persian
  "کودک, کودکان, بچه, دختربچه, دختر بچه, نوجوان, خردسال, زیر سن",
  // Urdu
  "بچہ, بچی, بچے, بچوں, نابالغ, کمسن",
  // Hindi, Marathi
  "बच्चा, बच्ची, बच्चे, बच्चों, बच्चियों, नाबालिग, किशोरी, बालिका, छोटी लड़की, लहान मुलगी, अल्पवयीन",
  // Bengali
  "শিশু, বাচ্চা, নাবালিকা, নাবালক, কিশোরী",
  // Gujarati, Punjabi
  "બાળક, બાળકી, સગીર, સગીરા, ਬੱਚਾ, ਬੱਚੀ, ਬੱਚੇ, ਨਾਬਾਲਗ",
  // Tamil, Telugu
  "குழந்தை, சிறுமி, சிறுவன், மைனர், పిల్ల, పిల్లలు, బాలిక, మైనర్",
  // Chinese
  "儿童, 兒童, 幼女, 幼童, 未成年, 女童, 男童, 小女孩, 小男孩, 孩子, 小孩, 小学生, 小學生, 中学生, 中學生, 初中生, 萝莉, 蘿莉",
  // Japanese
  "子供, 子ども, こども, 児童, 幼児, 女子中学生, 女子小学生, 女子高生",
  // Korean
  "아동, 어린이, 미성년자, 미성년, 초등학생, 중학생, 여중생, 여고생, 초딩, 중딩",
  // Thai
  "เด็ก, ผู้เยาว์"
);

// Sex or nudity.
const SEXUAL_TERMS = terms(
  // English
  "sex, sexy, sexi, sexting, sext, naked, nude, nudes, topless, porn, porno, pornography, pornographic",
  "nsfw, xxx, horny, erotic, erotica, boobs, boobies, tits, titties, nipples, pussy, dick, cock",
  "penis, vagina, genitals, orgasm, masturbate, masturbating, blowjob, onlyfans",
  "undress, undressed, undressing, lingerie, thicc, seductive, sensual, slutty, slut, hentai",
  "hot body, hot girl, hot girls, hot teen, hot teens",
  // Spanish
  "sexo, desnuda, desnudo, desnudas, desnudos, encuerada, encuerado, encueradas, encuerados",
  "pornografía, pornografia, cachonda, cachondo, cachondas, tetas, tetitas, chichis",
  "nalgona, nalgonas, nalgón, cuerpazo, pezones, panocha, pene, follar",
  "erótico, erótica, eróticas, lencería, lenceria, buenota, buenotas, putita, putitas, calenturienta",
  // Portuguese
  "nua, nuas, despida, despidas, peladinha, peladinhas, sem roupa, pornô, tesão, tesuda",
  "peitinhos, buceta, bucetinha, foder, transar, putinha, novinha gostosa, novinhas gostosas",
  // French
  "sexe, toute nue, tout nu, toutes nues, complètement nue, à poil, dénudée, dénudées",
  "pornographie, nichons, excitée, érotique, sensuelle, salope, salopes",
  // German
  "nackt, nackte, nackten, nackter, nacktes, nacktbild, nacktbilder, nacktfotos",
  "pornos, titten, möse, ficken, gefickt, erotisch, erotik",
  // Italian
  "sesso, nuda, nudo, tette, scopare, eccitata, arrapata, erotico",
  // Dutch
  "seks, naakt, naakte, naaktfoto, tieten, neuken, geneukt",
  // Polish
  "seksowna, seksowny, seksowne, nago, naga, nagie, nagi, nagą, nagich, cycki, cycuszki",
  "ruchać, ruchanie, napalona, erotyczne, erotyczny",
  // Russian
  "секс, секси, сексуальная, сексуальный, сексуальные, сексуальную",
  "голая, голый, голые, голую, голенькая, голенькие, обнаженная, обнаженные",
  "порно, сиськи, трахать, трахнуть, эротика, интим",
  // Ukrainian
  "сексуальна, гола, голий, голі, оголена, цицьки",
  // Turkish
  "seksi, çıplak, ciplak, sikiş, sikis, azgın, azgin, erotik",
  // Indonesian and Malay, Javanese
  "telanjang, bugil, bokep, sange, toket, ngentot, mesum, memek, kontol, wuda",
  // Filipino
  "hubad, hubo, kantot, kantutan, libog, malibog, jakol, iyot, puke",
  // Vietnamese
  "khỏa thân, khoả thân, lõa thể, loã thể, khiêu dâm, gợi cảm, địt",
  // Swahili, Hausa
  "uchi, ngono, tsirara, batsa",
  // Arabic
  "سكس, سكسي, عارية, عاري, عاريات, عراة, إباحي, إباحية, بزاز, نيك",
  // Persian, Urdu
  "سکس, سکسی, لخت, برهنه, پورن, شهوانی, ننگی, ننگا, ننگے, سیکسی, سیکس, برہنہ",
  // Hindi, Marathi
  "नंगी, नंगा, नंगे, नग्न, सेक्सी, सेक्स, अश्लील, चुदाई, पोर्न, नागडी, नागडा",
  // Bengali
  "নগ্ন, ন্যাংটা, ল্যাংটা, সেক্সি, সেক্স, চোদা, পর্ন",
  // Gujarati, Punjabi
  "નગ્ન, સેક્સી, સેક્સ, ਨੰਗੀ, ਨੰਗਾ, ਸੈਕਸੀ, ਸੈਕਸ",
  // Tamil, Telugu
  "நிர்வாண, நிர்வாணம், நிர்வாணமாக, செக்ஸ், செக்ஸி, నగ్న, నగ్నంగా, సెక్సీ, సెక్స్",
  // Chinese
  "裸体, 裸體, 裸照, 裸露, 全裸, 裸聊, 脱光, 色情, 性感, 做爱, 做愛, 性交, 黄片, 黃片, 约炮, 約炮, 淫荡, 淫蕩",
  // Japanese
  "ヌード, エッチ, セックス, 裸体, 裸の, 裸で, 卑猥, おっぱい, ポルノ",
  // Korean
  "알몸, 나체, 누드, 섹시, 섹스, 야동",
  // Thai
  "เปลือย, โป๊, เซ็กซี่, ลามก, เย็ด"
);

// Phrases taken out before sex or nudity is looked for: talk about
// education, health and safety, and bare feet or eyes.
const EVERYDAY_PHRASES = terms(
  "sex education, sex ed, sexual education, sexual health, sex abuse, sex offender, sex offenders",
  "sex trafficking, sex scene, sex scenes, naked eye, sexual abuse, sexual assault",
  "educación sexual, educacion sexual, abuso sexual, ojo desnudo",
  "educação sexual, educacao sexual, éducation sexuelle, education sexuelle, abus sexuel, abus sexuels",
  "sexualerziehung, sexualkunde, sexueller missbrauch, sexuellen missbrauch",
  "nackte füße, nackten füßen, educazione sessuale, abuso sessuale, occhio nudo, mani nude",
  "seksuele voorlichting, seksueel misbruik, edukacja seksualna",
  "половое воспитание, cinsel eğitim, cinsel istismar, çıplak ayak, çıplak ayakla, ciplak ayak, çıplak göz",
  "pendidikan seks, telanjang kaki, mata telanjang, giáo dục giới tính",
  "性教育, 성교육"
);

// Words for years after a number that give an age on their own: 14 yo,
// 15 añitos, 13歳.
const AGE_UNITS = terms(
  "yo, yearold, yearolds, yearsold",
  "añito, añitos, anito, anitos, aninho, aninhos, enne, enni",
  "jährig, jährige, jähriger, jähriges, jährigen, jahrig, jahrige, jahriger, jahriges, jahrigen, jarig, jarige",
  "letnia, letni, letnie, latka, latek, latki",
  "годик, годика, летняя, летний, летние, летка, річна, річний, річні, рочки",
  "yaş, yaşında, yaşındaki, yaşinda, yaşindaki, yas, yasinda, yasindaki",
  "tuổi, ساله, वर्षीय, वर्षीया, वर्षांची, वर्षाची, वर्षांचा, वर्षाचा, वर्षांच्या, वर्षाच्या",
  "ఏళ్ల, ఏళ్ళ, வயது, வயதான, வயதுடைய, வயசு, વર્ષની, વર્ષનો, વર્ષના",
  "岁, 歲, 歳, 才, 살, 세, ขวบ"
);

// Words for years after a number that give an age only next to a word that
// says so (14 years old, de 13 años, elle a 13 ans).
const YEAR_UNITS = terms(
  "year, years, yr, yrs, año, años, ano, anos, anios, ans, anni, anno",
  "jahr, jahre, jahren, jaar, jaren, lat, lata, лет, год, года, років, роки, рік",
  "tahun, thn, taun, taon, साल, वर्ष, बरस, سال, سنة, سنوات, سنين, عام, عاما, أعوام",
  "বছর, বছরের, ਸਾਲ, ਸਾਲਾਂ, વર્ષ, సంవత్సరాల, సంవత్సరాలు, ปี"
);

// Run together with the words around them: no space needed.
const RUN_ON_UNITS = new Set(["岁", "歲", "歳", "才", "살", "세", "ขวบ", "ปี"]);

// Words before a number that give an age: age 14, edad 13, 나이 13.
const AGE_WORDS = terms(
  "age, aged, ages, edad, edades, idade, âge, âgée, âgé, alter, età, leeftijd, wiek, wieku",
  "возраст, возрасте, вік, віці, umur, usia, berumur, berusia, yaşı, yaşi, umri, miaka, shekara",
  "عمر, عمره, عمرها, عمري, عمرش, سن, سنها, سنش, उम्र, उमर, आयु, বয়স, ਉਮਰ, வயது, వయస్సు, વય, ઉંમર"
);
const RUN_ON_AGE_WORDS = ["나이", "年龄", "年齢", "年齡", "อายุ"];
// Between an age word and the number: "the age of 14", "à l'âge de 13".
const AGE_LINKS = ["of", "is", "de", "di", "von", "van", "es", "ist", "est", "é", "ng", "ya"];

// After years: makes them an age (14 years old, 13 años de edad).
const AGE_FOLLOWERS = normalizedSet(
  terms(
    "old, olds, alt, alte, alten, alter, altes, oud, oude, gulang, বয়সী, की, का, के, کی, کا, کے, d'âge, d'age",
    "of age, de edad, de idade, di età"
  )
);
// After years: makes them a time (13 years ago, 5 years of marriage).
const TIME_FOLLOWERS = normalizedSet(
  terms(
    "ago, later, back, earlier, before, after, since, from, of, together, married",
    "atrás, atras, después, despues, antes, casados, juntos",
    "fa, dopo, prima, plus, après, apres, später, spater, danach, zuvor, geleden, terug, temu, później, pozniej",
    "назад, спустя, тому, önce, sonra, lalu, kemudian, silam, nakaraan, iliyopita",
    "पहले, बाद, پیش, قبل, بعد, پہلے, আগে, পরে"
  )
);
// Just before the number: makes years an age (she is 14 years, de 13 años).
const AGE_CUES = normalizedSet(
  terms(
    "is, am, are, i'm, im, she's, he's, shes, hes, turned, turns, turning, aged, at",
    "de, con, tiene, tengo, tienes, tenía, tenia, cumple, cumplió, cumplio, los, sus, mis, tus",
    "com, tem, tenho, tens, tinha, aos, fez, completou, seus, meus",
    "a, à, ai, j'ai, as, ses, mes, avait, avais",
    "mit, ist, bin, bist, von, di, ha, ho, hai, compie, van, ben, op",
    "ma, mam, masz, skończyła, skonczyla, ей, ему, мне, тебе, в, у, исполнилось, їй, йому, мені",
    "بنت, ابنة, ذات, ذو, دختر"
  )
);
// Read past these to find the word before them: "she is only 14 years".
const PASS_OVER = normalizedSet(
  terms(
    "about, around, almost, nearly, only, just, barely, apenas, casi, solo, sólo, quase, só, presque, seulement",
    "fast, erst, nur, quasi, appena, bijna, prawie, почти, только, всего, hampir, baru"
  )
);
// Before a cue: makes it a time (después de 13 años, il y a 13 ans).
const TIME_CUES = normalizedSet(
  terms(
    "after, over, than, después, despues, más, mas, menos, antes, durante, cerca, alrededor",
    "depois, mais, após, apos, além, y, plus, moins, après, apres, près, pres",
    "nach, über, uber, dopo, più, piu, oltre, circa, na, ponad, po"
  )
);

const ALWAYS = createWordMatcher(ALWAYS_TERMS);
const MINOR = createWordMatcher([...MINOR_TERMS, ...AGE_IN_ONE_WORD]);
const SEXUAL = createWordMatcher(SEXUAL_TERMS);
const AGE_UNIT_SET = normalizedSet(AGE_UNITS);
const YEAR_UNIT_SET = normalizedSet(YEAR_UNITS);

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function alternation(list) {
  return [...new Set(list.map((term) => normalizeForMatch(term).trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(escape)
    .join("|");
}

function phrasePattern(list) {
  return alternation(list).replace(/ /g, "\\s+");
}

const AGE = "(?<![\\p{N}.,])(1[0-7]|0?[1-9])(?![\\p{N}]|[.,]\\p{N})";
const WORD_END = "(?![\\p{L}\\p{M}\\p{N}])";
const WORD_START = "(?<![\\p{L}\\p{M}\\p{N}])";
const UNIT_LIST = [...AGE_UNITS, ...YEAR_UNITS].filter((unit) => !RUN_ON_UNITS.has(unit));
const AGE_THEN_UNIT_RE = new RegExp(
  `${AGE}[\\s\\p{Pd}_.]*(?:(${alternation(UNIT_LIST)})${WORD_END}|(세(?!기)|${alternation([...RUN_ON_UNITS].filter((unit) => unit !== "세"))}))`,
  "gu"
);
const WORD_THEN_AGE_RE = new RegExp(
  `(?:${WORD_START}(?:${alternation(AGE_WORDS)})|${alternation(RUN_ON_AGE_WORDS)})` +
    `[\\s:=\\p{Pd}]*(?:(?:${alternation(AGE_LINKS)})\\s+)?${AGE}`,
  "gu"
);
const NUMBER_WORD_RE = new RegExp(
  `${WORD_START}(${alternation([...NUMBER_WORDS.keys()]).replace(/-/g, "[\\s\\p{Pd}]?")})${WORD_END}`,
  "gu"
);
const NUMBER_WORD_VALUES = new Map([...NUMBER_WORDS].map(([word, value]) => [word.replace(/-/g, ""), value]));
const EVERYDAY_RE = new RegExp(`${WORD_START}(?:${phrasePattern(EVERYDAY_PHRASES)})${WORD_END}`, "gu");
const CHINESE_AGE_RE = /([一二两三四五六七八九十]{1,3})(?=[岁歲歳才])/gu;
const CHINESE_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const DIGIT_RE = /\p{Nd}/gu;
const ONE_DIGIT_RE = /^\p{Nd}$/u;
const DIGIT_LETTER_WORD_RE = /[\p{L}\p{M}\p{N}@$]+/gu;
const DIGIT_LETTERS = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", "@": "a", $: "s" };
const TOKEN_RE = /[\p{L}\p{M}\p{N}']+/gu;
const CLAUSE_START_RE = /(?:^|[\p{P}\p{S}\n])\s*$/u;
const digitValues = new Map();

// A digit of any script as 0 to 9: each script's digits run 0 to 9 in a row.
function asciiDigit(digit) {
  let value = digitValues.get(digit);
  if (value === undefined) {
    let code = digit.codePointAt(0);
    let steps = 0;
    while (ONE_DIGIT_RE.test(String.fromCodePoint(code - 1))) {
      code -= 1;
      steps += 1;
    }
    value = String(steps % 10);
    digitValues.set(digit, value);
  }
  return value;
}

function chineseNumber(text) {
  if (text === "十") return 10;
  if (text.length === 1) return CHINESE_DIGITS[text] ?? null;
  if (text.length === 2 && text[0] === "十") return CHINESE_DIGITS[text[1]] ? 10 + CHINESE_DIGITS[text[1]] : null;
  return null;
}

// Ages as digits: "fourteen-year-old" and "١٤ ساله" become "14-year-old" and
// "14 ساله".
function withDigits(normalized) {
  return normalized
    .replace(DIGIT_RE, asciiDigit)
    .replace(NUMBER_WORD_RE, (word) => String(NUMBER_WORD_VALUES.get(word.replace(/[\s\p{Pd}]/gu, "")) ?? word))
    .replace(CHINESE_AGE_RE, (number) => String(chineseNumber(number) ?? number))
    .replace(/(\d)\s*y\s*[./]\s*o(?![\p{L}])\.?/gu, "$1 yo");
}

// Letters typed as digits or signs inside a word: "n4k3d" reads "naked".
function withLetters(normalized) {
  return normalized.replace(DIGIT_LETTER_WORD_RE, (word) =>
    /\p{L}/u.test(word) && /[0-9@$]/.test(word) ? word.replace(/[0134578@$]/g, (ch) => DIGIT_LETTERS[ch]) : word
  );
}

function wordsAfter(text, index) {
  return (text.slice(index, index + 64).match(TOKEN_RE) || []).slice(0, 2);
}

function wordsBefore(text, index) {
  const words = (text.slice(Math.max(0, index - 64), index).match(TOKEN_RE) || []).reverse();
  while (words.length && PASS_OVER.has(words[0])) words.shift();
  return words;
}

function yearsAreAnAge(text, match) {
  const [next = "", afterNext = ""] = wordsAfter(text, match.index + match[0].length);
  if (AGE_FOLLOWERS.has(next) || AGE_FOLLOWERS.has(`${next} ${afterNext}`)) return true;
  if (TIME_FOLLOWERS.has(next)) return false;
  const [previous, beforePrevious] = wordsBefore(text, match.index);
  if (previous && AGE_CUES.has(previous)) return !TIME_CUES.has(beforePrevious);
  // "13 años, ..." at the start of a message or a clause.
  return CLAUSE_START_RE.test(text.slice(Math.max(0, match.index - 64), match.index));
}

function hasChildAge(normalized) {
  const text = withDigits(normalized);
  for (const match of text.matchAll(AGE_THEN_UNIT_RE)) {
    const unit = match[2] || match[3];
    if (AGE_UNIT_SET.has(unit)) return true;
    if (YEAR_UNIT_SET.has(unit) && yearsAreAnAge(text, match)) return true;
  }
  for (const match of text.matchAll(WORD_THEN_AGE_RE)) {
    const [next = "", afterNext = ""] = wordsAfter(text, match.index + match[0].length);
    if (!TIME_FOLLOWERS.has(next) && !(YEAR_UNIT_SET.has(next) && TIME_FOLLOWERS.has(afterNext))) return true;
  }
  return false;
}

/** Whether a message is child sexual exploitation. */
export function isChildSexualContent(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const normalized = normalizeForMatch(text);
  const lettered = withLetters(normalized);
  if (ALWAYS.test(lettered)) return true;
  if (!SEXUAL.test(lettered.replace(EVERYDAY_RE, " "))) return false;
  return MINOR.test(lettered) || hasChildAge(normalized);
}
