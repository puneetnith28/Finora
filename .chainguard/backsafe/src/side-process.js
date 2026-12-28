const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');

const SIDE = path.join(__dirname, 'side.js');
const MAX_RESTARTS = 2;

// A side that is stuck in a loop would outlive BackSafe.
const running = new Set();
process.on('exit', () => running.forEach((child) => child.kill('SIGKILL')));

function childEnvironment(extra) {
  const { NODE_OPTIONS, ...inherited } = process.env;
  return { ...inherited, ...extra };
}

function startSide({ root, projectDir, loader, timeout }) {
  const child = fork(SIDE, [root], {
    cwd: path.join(root, projectDir),
    env: childEnvironment(loader?.env),
    execArgv: loader?.nodeOptions ?? [],
    // Structured cloning keeps the BSON bytes intact.
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  running.add(child);
  const hasExited = once(child, 'exit').catch(() => {});
  hasExited.then(() => running.delete(child));
  // Models can send messages of their own, but they never see this key.
  const key = randomUUID();
  const pending = new Map();
  let lastId = 0;
  let loadingFile;

  const settle = (id, action) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    action(request);
  };
  const failAll = (reason) => {
    for (const id of [...pending.keys()]) settle(id, ({ reject }) => reject(new Error(reason)));
  };
  child.on('message', (message) => {
    if (message?.key !== key) return;
    const { loading, id, result, error } = message;
    if (loading) loadingFile = loading;
    else settle(id, ({ resolve, reject }) => (error === undefined ? resolve(result) : reject(new Error(error))));
  });
  child.on('exit', (code, signal) => failAll(`the process stopped unexpectedly (${signal ?? `exit code ${code}`})`));
  child.on('error', (error) => failAll(error.message));

  function request(type, payload) {
    return new Promise((resolve, reject) => {
      const id = (lastId += 1);
      const timer = setTimeout(() => {
        settle(id, () => reject(new Error(`it took longer than ${timeout} ms`)));
        child.kill('SIGKILL');
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      child.send({ id, type, payload }, (error) => error && settle(id, () => reject(error)));
    });
  }

  // The process is ready for requests only after this message. A failure is reported by 'exit'.
  child.send({ key }, () => {});
  const isRunning = () => child.exitCode === null && child.signalCode === null && !child.killed;
  // The files of a side can only be removed once its process is gone.
  const stop = () => {
    child.kill('SIGKILL');
    return hasExited;
  };
  return { request, isRunning, stop, loadingFile: () => loadingFile };
}

// Starts a side and loads its models. A file that hangs or crashes the process is
// left out and the rest is loaded again, so it does not hide the other results.
async function loadSide(options, entries, restarts = 0) {
  const side = startSide(options);
  try {
    const { failed, models } = await side.request('load', { entries, unbuilt: options.unbuilt });
    return { side, failed, models };
  } catch (error) {
    await side.stop();
    const culprit = side.loadingFile();
    if (!culprit || restarts === MAX_RESTARTS) {
      return { failed: entries.map(({ file }) => ({ file, reason: error.message })), models: [] };
    }
    const affected = entries.filter(({ file, imports }) => file === culprit || imports.includes(culprit));
    const rest = entries.filter((entry) => !affected.includes(entry));
    const failed = affected.map(({ file }) => ({ file, reason: error.message }));
    if (rest.length === 0) return { failed, models: [] };
    const others = await loadSide(options, rest, restarts + 1);
    return { ...others, failed: [...failed, ...others.failed] };
  }
}

// A side that starts again when a model stopped it, so that the next one is still checked.
async function openSide(options, entries) {
  let current = await loadSide(options, entries);
  const { failed, models } = current;
  async function request(type, payload) {
    if (!current.side?.isRunning()) current = await loadSide(options, entries);
    if (!current.side) throw new Error('the models could not be loaded again');
    return current.side.request(type, payload);
  }
  return { failed, models, side: { request, stop: async () => current.side?.stop() } };
}

module.exports = { openSide };
