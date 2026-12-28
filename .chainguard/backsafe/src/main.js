const { cleanUp, compare, emptyComparison } = require('./compare');
const { createGit } = require('./git');
const { createPlan } = require('./plan');
const { EXIT, isAccepted, render } = require('./report');
const { oneLine } = require('./text');

const ISSUES = 'https://github.com/puneetnith28/backsafe/issues';

function printDebug(plan) {
  for (const project of plan.projects) {
    console.log(oneLine(`debug: project ${project.dir} uses mongoose ${project.versions.new}`));
    for (const { file, reason } of project.models) console.log(oneLine(`debug: ${file} was chosen because ${reason}`));
  }
}

async function run({ root, env }) {
  const git = createGit(root);
  // A run that was killed may have left its files behind.
  cleanUp(root);
  const plan = createPlan({ git, root, env });
  if (plan.skipped) {
    for (const warning of plan.warnings ?? []) console.log(`Warning: ${oneLine(warning)}`);
    console.log(`SKIPPED: ${oneLine(plan.skipped)}`);
    return EXIT.SKIPPED;
  }
  if (env.BACKSAFE_DEBUG === '1') printDebug(plan);
  const comparison = plan.projects.length > 0 ? await compare(plan, { git, root, env }) : emptyComparison();
  // A model that was only renamed is still compared through its collection.
  const gone = plan.gone.filter(({ name }) => !comparison.matched.includes(name)).map(({ name, file }) =>
    `${name} is no longer defined (it was in ${file}). Its records stay in the database, and old code will use them again after a rollback.`);
  const { text, exitCode } = render({
    ...comparison,
    warnings: [...plan.warnings, ...comparison.warnings, ...gone],
    deleted: plan.deleted,
    found: plan.found,
    base: plan.base,
  }, {
    accepted: isAccepted(env.BACKSAFE_LABELS),
    strict: env.BACKSAFE_STRICT === '1',
    forPeople: env.BACKSAFE_OUTPUT === 'text',
  });
  console.log(text);
  return exitCode;
}

// Any failure of BackSafe itself is reported as "could not check", never as a pass.
async function main({ root, env }) {
  try {
    return await run({ root, env });
  } catch (error) {
    return reportFailure(error);
  }
}

// Reports a problem of BackSafe itself. It is never a pass, and never a failure of the change.
function reportFailure(error) {
  console.log(`COULD NOT CHECK: ${oneLine(error?.stderr || error?.message || error)}`);
  console.log(`If this looks like a mistake in BackSafe, please report it: ${ISSUES}`);
  return EXIT['COULD NOT CHECK'];
}

function stopAfterCrash(root, error) {
  const exitCode = reportFailure(error);
  try {
    cleanUp(root);
  } catch {
    // The folder is not ours, and the reason to stop was already printed.
  }
  process.exit(exitCode);
}

// Runs the check in this process. Exit code 1 means that a rollback would break, so an
// accident must never use it.
function start({ root, env }) {
  const stop = (error) => stopAfterCrash(root, error);
  process.on('uncaughtException', stop);
  process.on('unhandledRejection', stop);
  return main({ root, env }).catch(stop);
}

module.exports = { start };
