const CODE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;

function reasonToCheck({ file }, changedPaths, closure) {
  if (changedPaths.has(file)) return 'it changed';
  const imported = [...closure.files].find((name) => changedPaths.has(name));
  if (imported) return `it imports ${imported}, which changed`;
  // An import that cannot be followed might be the file that changed.
  if (closure.unresolved.length > 0 && [...changedPaths].some((name) => CODE.test(name))) {
    return `it imports ${closure.unresolved[0]}, which could not be followed`;
  }
  return undefined;
}

// The models a change can affect, each with the reason and what it imports.
function selectModels({ models, changes, imports }) {
  const changedPaths = new Set(changes.flatMap((change) => [change.path, change.from].filter(Boolean)));
  return models.flatMap((model) => {
    const closure = imports.closureOf(model.file);
    const reason = reasonToCheck(model, changedPaths, closure);
    return reason ? [{ ...model, reason, imports: [...closure.files] }] : [];
  });
}

module.exports = { selectModels };
