const { execFileSync } = require('node:child_process');

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const STATUS = { A: 'added', M: 'modified', T: 'modified', D: 'deleted', R: 'renamed' };

const splitNul = (text) => text.split('\0').filter(Boolean);

// Parses the output of `git diff --name-status -M -z`.
function parseChanges(text) {
  const fields = splitNul(text);
  const changes = [];
  for (let index = 0; index < fields.length; ) {
    const status = STATUS[fields[index][0]];
    if (!status) throw new Error(`git reported an unknown change type: ${fields[index]}`);
    if (status === 'renamed') {
      changes.push({ status, path: fields[index + 2], from: fields[index + 1] });
      index += 3;
    } else {
      changes.push({ status, path: fields[index + 1] });
      index += 2;
    }
  }
  return changes;
}

function createGit(root) {
  const run = (args, options) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
  const git = (...args) => run(args);

  const commitOf = (revision) => {
    try {
      return git('rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`).trim();
    } catch {
      return undefined;
    }
  };

  // Returns { revision }, or { reason } when there is nothing to compare with.
  function resolveBase(requested) {
    if (requested) {
      const revision = commitOf(requested);
      if (!revision) throw new Error(`the base revision ${requested} is not in this checkout`);
      return { revision };
    }
    const revision = commitOf('HEAD^1');
    if (revision) return { revision };
    const shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true';
    return {
      reason: shallow
        ? 'the checkout is shallow, so the earlier commit is not available'
        : 'there is no earlier commit to compare with',
    };
  }

  // Writes every file of a revision into a folder. `git archive` is not used, because
  // it leaves out what .gitattributes marks as export-ignore. The separate index keeps
  // the one of the repository as it is.
  function unpack(revision, directory, index) {
    const env = { ...process.env, GIT_INDEX_FILE: index };
    run(['read-tree', revision], { env });
    run(['checkout-index', '--all', '--force', `--prefix=${directory}/`], { env });
  }

  return {
    resolveBase,
    // Compared with the files on disk, which are also what gets loaded. In a check they are HEAD.
    changesSince: (base) => parseChanges(git('diff', '--name-status', '-M', '-z', base, '--')),
    files: (globs = []) => splitNul(git('ls-files', '-z', '--', ...globs.map((glob) => `:(glob)${glob}`))),
    filesAt: (revision) => splitNul(git('ls-tree', '-r', '-z', '--name-only', revision)),
    readAt: (revision, file) => git('cat-file', 'blob', `${revision}:${file}`),
    unpack,
  };
}

module.exports = { createGit, parseChanges };
