// Photos and videos never reach the text filters, so this is what decides
// whether explicit, violent or graphic media gets into a room at all.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stat } from "node:fs/promises";

import {
  combineMediaVerdicts,
  describeBlockedUpload,
  describeTooManyFiles,
  GRAPHIC_THRESHOLD,
  isRefusedMedia,
  isTooManyFiles,
  MAX_UPLOAD_BATCH,
  MEDIA_ALLOWED,
  MEDIA_BLOCKED,
  MEDIA_GRAPHIC,
  MEDIA_UNSCANNED,
  mediaChecksFor,
  mediaVerdict,
  normalizeMediaVerdict,
  screenUploadBatch,
  verdictFromPredictions,
  verdictFromSafety,
  videoSampleTimes,
} from "../lib/media-moderation.js";

describe("media moderation", () => {
  it("refuses a photo however the model divides up its score", () => {
    const at = (scores) => Object.entries(scores).map(([className, probability]) => ({ className, probability }));

    // Clearly explicit.
    assert.equal(verdictFromPredictions(at({ Porn: 0.97, Neutral: 0.03 })), MEDIA_BLOCKED);
    assert.equal(verdictFromPredictions(at({ Hentai: 0.8, Neutral: 0.2 })), MEDIA_BLOCKED);

    // Nudity usually lands here, which is most of what actually gets posted.
    assert.equal(verdictFromPredictions(at({ Sexy: 0.85, Neutral: 0.15 })), MEDIA_BLOCKED);

    // And the case that made this necessary: a split where no single class
    // looks decisive on its own but the photo is plainly not safe.
    assert.equal(verdictFromPredictions(at({ Porn: 0.3, Sexy: 0.45, Neutral: 0.25 })), MEDIA_BLOCKED);
    assert.equal(verdictFromPredictions(at({ Porn: 0.25, Hentai: 0.25, Neutral: 0.5 })), MEDIA_BLOCKED);

    // Ordinary photos still go through.
    assert.equal(verdictFromPredictions(at({ Neutral: 0.99, Sexy: 0.01 })), MEDIA_ALLOWED);
    assert.equal(verdictFromPredictions(at({ Drawing: 0.95, Neutral: 0.05 })), MEDIA_ALLOWED);

    // A beach photo scores some Sexy without being nudity.
    assert.equal(verdictFromPredictions(at({ Sexy: 0.5, Neutral: 0.45, Drawing: 0.05 })), MEDIA_ALLOWED);
  });

  it("can be tuned without editing the rule", () => {
    const split = [{ className: "Sexy", probability: 0.5 }, { className: "Neutral", probability: 0.5 }];
    assert.equal(verdictFromPredictions(split), MEDIA_ALLOWED);
    assert.equal(verdictFromPredictions(split, { combined: 0.4 }), MEDIA_BLOCKED);
  });

  it("says nothing rather than allowing when there is nothing to go on", () => {
    assert.equal(verdictFromPredictions([]), MEDIA_UNSCANNED);
    assert.equal(verdictFromPredictions(null), MEDIA_UNSCANNED);
    assert.equal(normalizeMediaVerdict("clean"), MEDIA_UNSCANNED);
  });

  it("refuses a violent or graphic picture, in its own words", () => {
    // The safety model's gore class decides it.
    assert.equal(verdictFromSafety({ NSFL: 0.74, NSFW: 0.04, SFW: 0.22 }), MEDIA_GRAPHIC);
    assert.equal(verdictFromSafety({ NSFL: GRAPHIC_THRESHOLD, NSFW: 0, SFW: 0.7 }), MEDIA_GRAPHIC);
    assert.equal(verdictFromSafety({ NSFL: 0.17, NSFW: 0.03, SFW: 0.8 }), MEDIA_ALLOWED);
    // A model that did not run says nothing, rather than clearing the picture.
    assert.equal(verdictFromSafety(null), MEDIA_UNSCANNED);
    assert.equal(verdictFromSafety({}), MEDIA_UNSCANNED);

    // Either model refuses; explicit says more, so it wins the words.
    assert.equal(combineMediaVerdicts(MEDIA_ALLOWED, MEDIA_GRAPHIC), MEDIA_GRAPHIC);
    assert.equal(combineMediaVerdicts(MEDIA_BLOCKED, MEDIA_GRAPHIC), MEDIA_BLOCKED);
    assert.equal(combineMediaVerdicts(MEDIA_ALLOWED, MEDIA_ALLOWED), MEDIA_ALLOWED);
    // One model that could not judge leaves it to the other, as before.
    assert.equal(combineMediaVerdicts(MEDIA_ALLOWED, MEDIA_UNSCANNED), MEDIA_ALLOWED);
    assert.equal(combineMediaVerdicts(MEDIA_UNSCANNED, MEDIA_GRAPHIC), MEDIA_GRAPHIC);
    assert.equal(combineMediaVerdicts(MEDIA_UNSCANNED, MEDIA_UNSCANNED), MEDIA_UNSCANNED);

    assert.equal(isRefusedMedia(MEDIA_GRAPHIC), true);
    assert.equal(isRefusedMedia(MEDIA_BLOCKED), true);
    assert.equal(isRefusedMedia(MEDIA_UNSCANNED), false);
    assert.equal(normalizeMediaVerdict(MEDIA_GRAPHIC), MEDIA_GRAPHIC);

    assert.match(describeBlockedUpload("trip.jpg", MEDIA_GRAPHIC), /"trip\.jpg" looks violent or graphic, so it was not sent/);
    assert.match(describeBlockedUpload("trip.jpg"), /looks explicit/);
    const decision = screenUploadBatch([{ fileName: "a.png", verdict: MEDIA_ALLOWED }, { fileName: "b.png", verdict: MEDIA_GRAPHIC }]);
    assert.equal(decision.allowed, false);
    assert.match(decision.reason, /"b\.png" looks violent or graphic/);
  });

  it("runs the picture checks a group's creator left on, and both everywhere else", () => {
    const explicit = [{ className: "Porn", probability: 0.9 }, { className: "Neutral", probability: 0.1 }];
    const clean = [{ className: "Neutral", probability: 0.95 }];
    const gory = { NSFL: 0.8, NSFW: 0.05, SFW: 0.15 };
    const calm = { NSFL: 0.02, NSFW: 0.02, SFW: 0.96 };

    assert.equal(mediaVerdict(explicit, gory), MEDIA_BLOCKED);
    assert.equal(mediaVerdict(explicit, gory, { explicit: true, graphic: true }), MEDIA_BLOCKED);
    // Explicit off: a picture that is also violent is still refused for that.
    assert.equal(mediaVerdict(explicit, gory, { explicit: false, graphic: true }), MEDIA_GRAPHIC);
    assert.equal(mediaVerdict(explicit, calm, { explicit: false, graphic: true }), MEDIA_ALLOWED);
    assert.equal(mediaVerdict(clean, gory, { explicit: true, graphic: false }), MEDIA_ALLOWED);
    assert.equal(mediaVerdict(explicit, gory, { explicit: true, graphic: false }), MEDIA_BLOCKED);
    assert.equal(mediaVerdict(explicit, gory, { explicit: false, graphic: false }), MEDIA_UNSCANNED);

    const group = (moderation) => ({ isDM: false, moderation });
    assert.deepEqual(mediaChecksFor(group({})), { explicit: true, graphic: true });
    // A room from before the checks could be turned off has both.
    assert.deepEqual(mediaChecksFor(group(undefined)), { explicit: true, graphic: true });
    assert.deepEqual(mediaChecksFor(undefined), { explicit: true, graphic: true });
    assert.deepEqual(mediaChecksFor(group({ explicitMediaFilter: false })), { explicit: false, graphic: true });
    assert.deepEqual(mediaChecksFor(group({ graphicMediaFilter: false })), { explicit: true, graphic: false });
    assert.equal(mediaChecksFor(group({ explicitMediaFilter: false, graphicMediaFilter: false })), null);
    assert.equal(mediaChecksFor({ isDM: true, moderation: {} }), null);
  });

  it("stops the whole batch when one file is refused", () => {
    const ok = [{ fileName: "a.png", verdict: MEDIA_ALLOWED }, { fileName: "b.png", verdict: MEDIA_UNSCANNED }];
    assert.equal(screenUploadBatch(ok).allowed, true);

    const bad = [...ok, { fileName: "c.png", verdict: MEDIA_BLOCKED }];
    const decision = screenUploadBatch(bad);
    assert.equal(decision.allowed, false);
    assert.equal(decision.blocked.length, 1);
    assert.match(decision.reason, /c\.png/);

    // With more than one refusal the message stops naming files.
    const worse = screenUploadBatch([...bad, { fileName: "d.png", verdict: MEDIA_BLOCKED }]);
    assert.equal(worse.blocked.length, 2);
    assert.doesNotMatch(worse.reason, /c\.png/);
  });

  it("bounds how many files one send may carry", () => {
    assert.equal(isTooManyFiles(MAX_UPLOAD_BATCH), false);
    assert.equal(isTooManyFiles(MAX_UPLOAD_BATCH + 1), true);
    assert.match(describeTooManyFiles(40), new RegExp(`${MAX_UPLOAD_BATCH}`));
  });

  it("samples a video away from its first and last frame", () => {
    const times = videoSampleTimes(60, 4);
    assert.equal(times.length, 4);
    assert.ok(times[0] > 0, "a clip that opens on black tells you nothing");
    assert.ok(times.at(-1) < 60, "nor does the cut at the end");
    assert.deepEqual([...times].sort((a, b) => a - b), times);

    // A clip shorter than the sample count is not sampled more than once a second.
    assert.equal(videoSampleTimes(2, 8).length, 2);
    assert.deepEqual(videoSampleTimes(0), [0]);
    assert.deepEqual(videoSampleTimes(NaN), [0]);
  });

  it("keeps the model and the library local to the app", async () => {
    const scanner = await readFile(new URL("../lib/media-scanner.js", import.meta.url), "utf8");

    // PeerChat has no build step and a room should not need the open web to
    // decide what it accepts.
    assert.doesNotMatch(scanner, /https?:\/\//);
    assert.match(scanner, /nsfw-model\/model\.json/);
    assert.match(scanner, /safety-model\/weights/);
    assert.match(scanner, /\.\/tf-core\.min\.js/);

    // 5 MB has no business loading on a startup that never attaches a file.
    assert.match(scanner, /if \(!modelPromise\)/);

    const model = await stat(new URL("../lib/nsfw-model/group1-shard1of1", import.meta.url));
    assert.ok(model.size > 1_000_000, "the weights are missing");
    const safety = await stat(new URL("../lib/safety-model/weights", import.meta.url));
    assert.ok(safety.size > 1_000_000, "the safety model's weights are missing");
    // Loaded with the first picture, after nsfwjs, whose engine it runs on.
    assert.match(scanner, /if \(!safetyPromise\)/);
    assert.match(scanner, /safetyPromise = loadMediaModel\(\)/);
  });

  it("checks every file before uploading any of them", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const handler = app.slice(app.indexOf('$("file-input")?.addEventListener'), app.indexOf("async function uploadAndSendFile"));

    // Scan all, decide once, then upload. Uploading as we go would leave half
    // a batch in the room when the third file is refused.
    // Anchor on the real call, not the bare name, so a comment cannot fool it.
    const scanAt = handler.indexOf("await scanMediaFile(file, checks)");
    const uploadAt = handler.indexOf("await uploadAndSendFile(file, roomKey, { forwarded })");
    assert.ok(scanAt > -1 && uploadAt > scanAt, "the upload must come after the scan");
    assert.match(handler, /screenUploadBatch/);
    assert.match(handler, /isTooManyFiles/);
  });

  it("detects an image by its extension when the file has no MIME type", async () => {
    const scanner = await readFile(new URL("../lib/media-scanner.js", import.meta.url), "utf8");
    const fn = scanner.slice(scanner.indexOf("export async function scanMediaFile"));

    // A picked file often arrives with an empty file.type. Gating on that alone
    // let an explicit image with no MIME type past the upload check, and it was
    // only caught on the way back in.
    assert.match(fn, /!type && IMAGE_EXT\.test\(name\)/);
    assert.match(fn, /!type && VIDEO_EXT\.test\(name\)/);
    assert.match(scanner, /IMAGE_EXT = .*jpe\?g/);
  });

  it("does not hide the sender's own media back to them", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const hydrate = app.slice(app.indexOf("function hydrateEncryptedMedia"), app.indexOf("function legacyAttachmentHtml"));

    // The sender already screened it on the way out, so re-checking on their own
    // screen only means seeing their own picture hidden from them.
    assert.match(app, /function isOwnMessageMedia\(el\)/);
    assert.match(app, /el\.closest\("\.msg-right"\)/);
    assert.match(hydrate, /own \? \(el\.src = src\) : screenIncomingMedia/);
    assert.match(hydrate, /if \(isOwnMessageMedia\(el\)\) continue/);
  });

  it("funnels every way in through the same screen", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");

    // Drag-and-drop used to call uploadAndSendFile directly and skip the screen
    // entirely. Now the picker and the drop path share one function, and the
    // upload call lives only inside it.
    assert.match(app, /async function screenAndUploadFiles\(selected, \{ roomKey = S\.activeRoom, forwarded = false \} = \{\}\)/);
    const drop = app.slice(app.indexOf('msgArea.addEventListener("drop"'), app.indexOf("$(\"set-avatar-input\")"));
    assert.match(drop, /screenAndUploadFiles\(\[\.\.\.\(e\.dataTransfer\?\.files \|\| \[\]\)\]\)/);
    assert.doesNotMatch(drop, /uploadAndSendFile\(/);
    // ... and it takes every dropped file, not just the first.
    assert.doesNotMatch(drop, /files\?\.\[0\]/);
    assert.equal((app.match(/await uploadAndSendFile\(/g) || []).length, 1, "uploads happen in exactly one place");
    // A forwarded file goes through it as well, into the chat it goes to.
    const forward = app.slice(app.indexOf("async function forwardSelected"), app.indexOf("async function forwardedFile"));
    assert.match(forward, /screenAndUploadFiles\(\[await forwardedFile\(item\.file, fromRoom\)\], \{ roomKey: targetRoomKey, forwarded: true \}\)/);
    assert.doesNotMatch(forward, /uploadAndSendFile\(/);

    // A profile or room picture is broadcast to every peer, so each is picked
    // in one place, which screens it before it is even resized.
    const picker = app.slice(app.indexOf("const pictures = createPicturePick("));
    const guard = picker.indexOf("await refuseUnsafePicture(file)");
    assert.ok(guard > -1 && guard < picker.indexOf("resizeImage(file)"), "a picture must be screened before it is resized");
    assert.equal(app.match(/(?<!function )resizeImage\(/g)?.length, 1);
    for (const input of ["set-avatar-input", "new-room-avatar-input", "edit-room-avatar-input"]) {
      assert.ok(app.includes(`$("${input}")?.addEventListener("change", (e) => pictures.pick(e.target, `), `${input} must be screened`);
    }
  });

  // A room shows a picture to everyone in it at once, which is what the screen
  // is for. A direct message reaches one person, who can block the sender, and
  // mobile already sends those unscreened.
  it("screens a room upload and lets a direct message through, same as mobile", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const fn = app.slice(app.indexOf("async function screenAndUploadFiles"), app.indexOf("async function refuseUnsafePicture"));

    // Asked of the chat the files go to, which for a forwarded file is not the
    // one on screen, with the checks its creator left on.
    assert.match(fn, /const checks = mediaChecksFor\(S\.rooms\[roomKey\]\);\s*\n\s*if \(checks\) \{/);
    const guard = fn.indexOf("if (checks)");
    const scan = fn.indexOf("await scanMediaFile(file, checks)");
    const upload = fn.indexOf("await uploadAndSendFile(file, roomKey, { forwarded })");
    assert.ok(guard > -1, "the direct message case has to be asked about");
    assert.ok(guard < scan, "the scan sits inside the guard");
    assert.ok(scan < upload, "and still runs before anything is uploaded");

    // The batch cap is not a content check, so it applies either way.
    assert.ok(fn.indexOf("isTooManyFiles(files.length)") < guard);

    // A profile or room picture shows outside the room, so it gets both checks
    // whatever the room says.
    assert.match(app, /async function refuseUnsafePicture\(file\) \{\s*\n\s*const decision = screenUploadBatch\(\[\{ fileName: file\.name, verdict: await scanMediaFile\(file\) \}\]\);/);
  });

  // Hiding a picture is a warning, not a verdict. The classifier is wrong often
  // enough that whoever was sent it has to be able to look.
  it("lets a reader open a picture the screen hid", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");

    const fn = app.slice(app.indexOf("function hideMediaBehindNotice"), app.indexOf("// Your own upload was already screened"));
    assert.match(fn, /Hidden: this looks explicit/);
    assert.match(fn, /verdict === MEDIA_GRAPHIC \? "Hidden: this looks violent or graphic"/);
    assert.match(fn, /Show anyway/);
    // Opening it puts the original element back with its real source, rather
    // than leaving a second copy behind.
    assert.match(fn, /el\.src = src;\s*\n\s*notice\.replaceWith\(el\);/);
    assert.match(css, /\.msg-media-reveal \{/);

    // The screen itself still runs on everything that arrives.
    assert.match(app, /const verdict = await scanMediaUrl\(src, kind\);/);
  });

  // Revealing used to have to be done twice: the pane is rebuilt whenever a
  // message arrives, and the screen ran again over the picture that had just
  // been opened, so it went straight back to hidden.
  it("keeps a picture open once the reader has opened it", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");

    // Outside the render, so a rebuilt pane cannot forget it.
    assert.match(app, /const revealedMedia = new Set\(\);/);
    const reveal = app.slice(app.indexOf("function hideMediaBehindNotice"), app.indexOf("// Your own upload was already screened"));
    assert.match(reveal, /revealedMedia\.add\(src\);/);
  });

  it("refuses a dropped folder instead of uploading an empty entry", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const fn = app.slice(app.indexOf("async function screenAndUploadFiles"), app.indexOf("async function refuseUnsafePicture"));

    // There is no directory upload. A dropped folder arrives as a 0-byte
    // pseudo-file, not its contents, so it is filtered out and named as such.
    assert.match(fn, /filter\(\(file\) => file && file\.size > 0\)/);
    assert.match(fn, /Empty files and folders cannot be sent/);
  });

  it("keeps what renders and what is screened in step", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const scanner = await readFile(new URL("../lib/media-scanner.js", import.meta.url), "utf8");

    // Pull the real regex literals out and run filenames through them, rather
    // than comparing token lists: jpe?g and jpg|jpeg spell the same thing.
    const literal = (src, label) => {
      const raw = src.match(new RegExp(`${label}[^/]*?(/\\\\\\..+?/i)`))?.[1];
      assert.ok(raw, `could not find the ${label} pattern`);
      // eslint-disable-next-line no-eval
      return eval(raw);
    };
    const renderImage = literal(app, "function isImageFile");
    const renderVideo = literal(app, "function isVideoFile");
    const screenImage = literal(scanner, "IMAGE_EXT =");
    const screenVideo = literal(scanner, "VIDEO_EXT =");

    // A format that renders but is not recognised by the screener uploads
    // unchecked. That is exactly how heic slipped past.
    const candidates = ["jpg", "jpeg", "png", "gif", "webp", "avif", "heic", "heif",
                        "mp4", "mov", "m4v", "webm", "mkv", "avi", "3gp", "ogg"];
    for (const ext of candidates) {
      const name = `holiday.${ext}`;
      if (renderImage.test(name) && ext !== "svg") {
        assert.ok(screenImage.test(name), `${ext} renders as an image but is never screened`);
      }
      if (renderVideo.test(name)) {
        assert.ok(screenVideo.test(name), `${ext} renders as video but is never screened`);
      }
    }

    // An iPhone writes these by default, so leaving them out missed the
    // commonest photo on the platform.
    for (const ext of ["heic", "heif", "avif"]) {
      assert.ok(screenImage.test(`photo.${ext}`), `${ext} must be screened`);
    }
  });

  it("screens what arrived, not only what is sent", async () => {
    const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
    const scanner = await readFile(new URL("../lib/media-scanner.js", import.meta.url), "utf8");

    // The sending side can be stripped out by anyone running a modified build,
    // which is why the text filters check inbound messages too.
    assert.match(scanner, /export async function scanMediaUrl/);
    const hydrate = app.slice(app.indexOf("async function screenIncomingMedia"), app.indexOf("function hydrateEncryptedMedia"));
    assert.match(hydrate, /await scanMediaUrl\(src, kind\)/);

    // The picture must not be shown before the verdict is in. The one way past
    // that is a picture the reader already asked to see, which is checked for
    // first and returns before anything else happens.
    assert.match(hydrate, /if \(revealedMedia\.has\(src\)\) \{/);
    const unrevealed = hydrate.slice(hydrate.indexOf("const kind ="));
    assert.ok(unrevealed.indexOf("scanMediaUrl") < unrevealed.indexOf("el.src = src"));
    assert.match(hydrate, /if \(isRefusedMedia\(verdict\)\) \{\s*\n\s*hideMediaBehindNotice\(el, src, verdict\);/);

    // Both the encrypted and the plain path go through it.
    const hydrateBody = app.slice(app.indexOf("function hydrateEncryptedMedia"), app.indexOf("function legacyAttachmentHtml"));
    assert.equal((hydrateBody.match(/screenIncomingMedia/g) || []).length, 2);
  });
});

// A bubble in a narrow chat, such as one side of a split window, is narrower
// than 280px. Held to 280px alone, a photo spilled out of it by up to 174px.
describe("a photo in a narrow chat", () => {
  it("stays inside its bubble", async () => {
    const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
    assert.match(css, /\.msg-file-img \{\s+max-width: min\(280px, 100%\); max-height: 240px;/);
  });
});
