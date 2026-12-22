// Who reacted with one emoji, as its bubble shows it: you first, once for all
// your devices, then the others, with the rest counted past the first few.
export const NAMES_SHOWN = 10;

export function whoReacted(users, { isOwn, nameOf, shown = NAMES_SHOWN }) {
  let you = false;
  const names = [];
  for (const user of users) {
    if (isOwn(user.peerId)) you = true;
    else names.push(nameOf(user));
  }
  if (you) names.unshift("You");
  const more = names.length - shown;
  return more > 0 ? `${names.slice(0, shown).join(", ")} and ${more} more` : names.join(", ");
}
