// Settings and Edit Room ask before they close with something not saved, and
// Save waits for a picture that is still being checked.

/** What a form's fields hold, to tell later if one changed. Its picture is kept apart. */
export function formState(form) {
  const fields = [...form.elements].filter((el) => !["file", "button", "submit"].includes(el.type));
  return JSON.stringify(fields.map((el) => (el.type === "checkbox" ? el.checked : el.value?.trim())));
}

/**
 * A picture picked for a profile or a room. `prepare` checks it and makes it
 * smaller, which takes a moment, then `use` gets it, unless another was
 * picked or its window closed first. `refused` hears why one was not taken.
 */
export function createPicturePick({ prepare, refused }) {
  let reading = null;
  return {
    busy: () => reading !== null,
    drop: () => { reading = null; },
    /** Once the picture is in: true, or false when it was refused. */
    settled: () => Promise.resolve(reading).then(() => true, () => false),
    async pick(input, use) {
      const file = input.files?.[0];
      // So the same picture can be picked again.
      input.value = "";
      if (!file) return;
      const mine = prepare(file);
      reading = mine;
      try {
        const picture = await mine;
        if (reading === mine) use(picture);
      } catch (err) {
        if (reading === mine) refused(err);
      } finally {
        if (reading === mine) reading = null;
      }
    },
  };
}
