// Differences between two schemas that validation cannot reveal. They are guesses
// about how the fields are used, so they are only ever warnings.

const nameOf = (key) => key.replace(/\.0(?=\.|$)/g, '');
const isItem = (key) => key.endsWith('.0');

const ancestorsOf = (key) => key.split('.').slice(1).map((_, index) => key.split('.').slice(0, index + 1).join('.'));

// The fields of `one` that `other` does not have, without those inside another one.
function missingFrom(one, other) {
  const missing = Object.keys(one).filter((key) => !isItem(key) && !(key in other));
  return missing.filter((key) => !ancestorsOf(key).some((parent) => missing.includes(parent)));
}

function removedFields(name, before, after) {
  const removed = missingFrom(before, after);
  const added = missingFrom(after, before);
  return removed.map((key) => {
    const sameType = (list, fields) => list.filter((other) => fields[other].instance === before[key].instance);
    const [replacement, ...others] = sameType(added, after);
    const isRename = replacement && others.length === 0 && sameType(removed, before).length === 1;
    const what = isRename
      ? `was removed, or renamed to ${nameOf(replacement)}`
      : 'was removed';
    return `${name}.${nameOf(key)} ${what}. After a rollback, old code finds it missing on the records that new code creates. ` +
      'If old code still needs it, keep writing it for one more release.';
  });
}

// Records that old code creates after a rollback will not have these fields.
function newlyRequiredFields(name, before, after) {
  return Object.keys(after)
    .filter((key) => !isItem(key) && after[key].required && !after[key].hasDefault && !after[key].managed)
    .filter((key) => !before[key]?.required)
    // Inside something that old code never writes, nothing is missing.
    .filter((key) => ancestorsOf(key).every((parent) => !(parent in after) || parent in before))
    .map((key) => `${name}.${nameOf(key)} is now required and has no default. After a rollback, old code may create records without it, ` +
      'and new code will refuse to save those later. Give it a default, or fill it in before you release again.');
}

module.exports = { newlyRequiredFields, removedFields };
