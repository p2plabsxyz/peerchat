// A new profile picture was lost by a click beside Settings before Save. Now
// Settings and Edit Room ask first, Save or Discard, and Save waits for a
// picture that is still being checked.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPicturePick, formState } from "../lib/unsaved-changes.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const between = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

describe("what a form holds", () => {
  const form = () => ({
    elements: [
      { type: "file", value: "C:\\fakepath\\me.png" },
      { type: "text", value: "Ada" },
      { type: "textarea", value: "Hello" },
      { type: "checkbox", value: "on", checked: true },
      { type: "select-one", value: "10" },
      { type: "submit", value: "" },
      { type: "button", value: "" },
    ],
  });

  it("is the same until a field changes", () => {
    const opened = formState(form());
    const spaced = form();
    spaced.elements[1].value = "Ada ";
    assert.equal(formState(spaced), opened);
    for (const [index, change] of [[1, { value: "Eve" }], [2, { value: "" }], [3, { checked: false }], [4, { value: "5" }]]) {
      const changed = form();
      Object.assign(changed.elements[index], change);
      assert.notEqual(formState(changed), opened, String(index));
    }
  });

  it("leaves out buttons and the picture, which is kept apart", () => {
    const opened = formState(form());
    const other = form();
    other.elements[0].value = "";
    other.elements.push({ type: "button", value: "Unblock" });
    assert.equal(formState(other), opened);
  });
});

describe("a picked picture", () => {
  const input = (file) => ({ files: file ? [file] : [], value: "C:\\fakepath\\me.png" });
  const later = () => {
    const wait = {};
    wait.promise = new Promise((resolve, reject) => Object.assign(wait, { resolve, reject }));
    return wait;
  };

  it("is waited for by Save, and in place by then", async () => {
    const checking = later();
    const used = [];
    const pictures = createPicturePick({ prepare: () => checking.promise, refused: assert.fail });
    assert.equal(await pictures.settled(), true);
    const box = input("me.png");
    const picking = pictures.pick(box, (picture) => used.push(picture));
    // So the same file can be picked again after Discard.
    assert.equal(box.value, "");
    assert.equal(pictures.busy(), true);
    const saved = pictures.settled().then((ok) => { assert.deepEqual(used, ["small"]); return ok; });
    checking.resolve("small");
    assert.equal(await saved, true);
    await picking;
    assert.equal(pictures.busy(), false);
  });

  it("that is refused says why once, and stops the save", async () => {
    const checking = later();
    const said = [];
    const pictures = createPicturePick({ prepare: () => checking.promise, refused: (err) => said.push(err.message) });
    const picking = pictures.pick(input("bad.png"), assert.fail);
    const saved = pictures.settled();
    checking.reject(new Error("It looks explicit."));
    assert.equal(await saved, false);
    await picking;
    assert.deepEqual(said, ["It looks explicit."]);
    assert.equal(pictures.busy(), false);
  });

  it("gives way to one picked after it", async () => {
    const slow = later();
    const used = [];
    const pictures = createPicturePick({ prepare: (file) => (file === "one" ? slow.promise : Promise.resolve(file)), refused: assert.fail });
    const first = pictures.pick(input("one"), (picture) => used.push(picture));
    await pictures.pick(input("two"), (picture) => used.push(picture));
    slow.resolve("one");
    await first;
    assert.deepEqual(used, ["two"]);
  });

  it("goes nowhere once its window has closed, refused or not", async () => {
    for (const end of ["resolve", "reject"]) {
      const checking = later();
      const pictures = createPicturePick({ prepare: () => checking.promise, refused: assert.fail });
      const picking = pictures.pick(input("me.png"), assert.fail);
      pictures.drop();
      assert.equal(pictures.busy(), false);
      checking[end](new Error("late"));
      await picking;
    }
  });

  it("changes nothing when none was picked", async () => {
    const pictures = createPicturePick({ prepare: assert.fail, refused: assert.fail });
    await pictures.pick(input(null), assert.fail);
    assert.equal(pictures.busy(), false);
  });
});

describe("closing Settings or Edit Room", () => {
  it("goes through the question by a click beside it, Cancel or Escape", () => {
    assert.match(app, /classList\.contains\("modal"\) \|\| e\.target\.hasAttribute\("data-close"\)\) dismissModals\(\);/);
    const keys = between('document.addEventListener("keydown"', "\n});");
    assert.match(keys, /if \(document\.querySelector\("\.modal\.open"\)\) \{\s*dismissModals\(\);/);
    assert.match(between("function openSettings(", "\n}\n"), /openEditor\("settings-modal"\);/);
    assert.match(between("function openEditRoom(", "\n}\n"), /openEditor\("edit-room-modal"\);/);
    for (const id of ["settings-modal", "settings-form", "edit-room-modal", "edit-room-form", "unsaved-save", "unsaved-discard"]) {
      assert.ok(html.includes(`id="${id}"`), id);
    }
    // The question is drawn over the editor it is about.
    assert.ok(html.indexOf('id="unsaved-modal"') > html.indexOf('id="settings-modal"'));
  });

  it("saves with a picture that is still being checked", () => {
    for (const start of ['$("create-room-form")?.addEventListener("submit"', '$("edit-room-form")?.addEventListener("submit"', '$("settings-form")?.addEventListener("submit"']) {
      const submit = between(start, "\n});");
      const waits = submit.indexOf("await pictures.settled()");
      assert.ok(waits > 0 && waits < submit.search(/(?:chat\.(?:createRoom|updateRoom|saveProfile))\(/), start);
    }
    assert.equal(app.match(/pictures\.pick\(e\.target,/g)?.length, 3);
    assert.equal(app.match(/refuseUnsafePicture\(file\)/g)?.length, 2);
  });
});
