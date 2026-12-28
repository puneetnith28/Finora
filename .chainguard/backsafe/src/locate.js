// Finds the line that defines a field, so that the annotation lands next to it.
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);

// Only a single match counts. Pointing at the wrong line would be worse than none.
function lineOf(source, field) {
  const name = field.split('.').at(-1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const definition = new RegExp(`(?:^|[\\s{,])(['"]?)${name}\\1\\s*:`);
  // `status: string;` in an interface, or an interface on one line. A property of an
  // object never ends with a semicolon.
  const typeOnly = new RegExp(`^\\s*(?:export\\s+)?(?:interface|type)\\s|^\\s*(?:readonly\\s+)?(['"]?)${name}\\1\\s*:.*;\\s*$`);
  const lines = source.split('\n').flatMap((line, index) => (!isComment(line) && definition.test(line) && !typeOnly.test(line) ? [index + 1] : []));
  return lines.length === 1 ? lines[0] : undefined;
}

// Looks in the files that changed first, because the schema may be in a file that
// the model imports.
function locateField({ tree, file, imports, changes, field }) {
  const changed = new Set(changes.map((change) => change.path));
  const candidates = [...new Set([...imports.filter((name) => changed.has(name)), file])];
  for (const candidate of candidates) {
    const line = candidate && lineOf(tree.read(candidate) ?? '', field);
    if (line) return { file: candidate, line };
  }
  return { file };
}

module.exports = { lineOf, locateField };
