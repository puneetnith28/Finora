const { snippetFor, stepsFor } = require('./fixes');
const { count, oneLine } = require('./text');

const EXIT = { PASS: 0, WARN: 0, SKIPPED: 0, FAIL: 1, 'COULD NOT CHECK': 2 };
const ACCEPT_LABEL = 'backsafe:accept';
const MAX_VALUES = 8;
const SHORT_COMMIT = 12;
// GitHub shows at most 50 annotations for a check. The log lists every problem.
const MAX_ANNOTATIONS = 40;
const GUIDE = 'https://github.com/puneetnith28/backsafe#fixing-a-failure';

const escapeMessage = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const escapeProperty = (text) => escapeMessage(text).replaceAll(':', '%3A').replaceAll(',', '%2C');

function listed(values) {
  const shown = values.slice(0, MAX_VALUES).join(', ');
  return values.length > MAX_VALUES ? `${shown} and ${values.length - MAX_VALUES} more` : shown;
}

const placeOf = ({ file, line }) => (line ? `${file}:${line}` : file);
const mayWrite = ({ values }) => `New code may write: ${listed(values)}`;
const oldCodeDoes = ({ message }) =>
  `Old code: save() rejects a record like that, even when only another field was edited. ${message}`;

function describeFinding(finding, number) {
  const steps = stepsFor(finding).map((step) =>
    (step.code ? `       ${step.code}` : `     ${oneLine(step)}`));
  return [
    '',
    `${number}. ${oneLine(`${finding.model}.${finding.field}${finding.file ? ` in ${placeOf(finding)}` : ''}`)}`,
    `   ${oneLine(mayWrite(finding))}`,
    `   ${oneLine(oldCodeDoes(finding))}`,
    '   Fix:',
    ...steps,
  ];
}

function annotation(finding, level) {
  const properties = [
    finding.file && `file=${escapeProperty(finding.file)}`,
    finding.line && `line=${finding.line}`,
  ].filter(Boolean).join(',');
  const text = [
    oneLine(`A rollback would break ${finding.model}.${finding.field}.`),
    oneLine(mayWrite(finding)),
    oneLine(oldCodeDoes(finding)),
    'Fix:',
    ...stepsFor(finding).map((step) => step.code ?? oneLine(step)),
  ].join('\n');
  return `::${level}${properties ? ` ${properties}` : ''}::${escapeMessage(text)}`;
}

// One line for each problem, for coding agents and scripts.
function machineLine(finding, accepted) {
  const { model, field, file, line, kind, values, message } = finding;
  return `BACKSAFE_JSON ${JSON.stringify({
    version: 1,
    model: oneLine(model),
    field: oneLine(field),
    file,
    line,
    kind,
    values: values.slice(0, MAX_VALUES),
    reason: oneLine(message),
    fix: stepsFor(finding).filter((step) => !step.code).map((step) => oneLine(step)),
    snippet: snippetFor(finding),
    accepted,
  })}`;
}

function verdictOf({ findings, checked, skipped, warnings, isNew, notes }, { accepted, strict }) {
  if (strict && skipped.length > 0 && (findings.length === 0 || accepted)) return 'COULD NOT CHECK';
  if (findings.length > 0) return accepted ? 'WARN' : 'FAIL';
  if (skipped.length > 0) return checked.length > 0 ? 'WARN' : 'COULD NOT CHECK';
  if (warnings.length > 0) return 'WARN';
  return checked.length > 0 || isNew.length > 0 || notes.length > 0 ? 'PASS' : 'SKIPPED';
}

function headline(verdict, { findings, checked, skipped, warnings, deleted }) {
  if (verdict === 'COULD NOT CHECK') return `${skipped[0].name}: ${skipped[0].reason}`;
  if (verdict === 'FAIL') {
    return `after a rollback, old code could not save every record this change may write (${count(findings.length, 'problem')}).`;
  }
  if (findings.length > 0) {
    return `${count(findings.length, 'problem')} accepted with the label ${ACCEPT_LABEL}. A rollback may fail to save records.`;
  }
  if (verdict === 'WARN') {
    return skipped.length > 0
      ? `${count(checked.length, 'model')} checked without problems, but ${skipped.length} could not be checked.`
      : `no problem found, but ${count(warnings.length, 'thing')} to look at.`;
  }
  if (verdict === 'PASS') {
    return checked.length > 0
      ? `old code can save the new records that were tried (${listed(checked)}).`
      : 'old code does not have the models that changed.';
  }
  return deleted.length > 0 ? 'the only model changes are deletions.' : 'no model is affected by this change.';
}

const section = (title, lines) => (lines.length > 0 ? ['', `${title}:`, ...lines.map((line) => `  - ${oneLine(line)}`)] : []);

function summary({ findings, checked, skipped, warnings, found, base }) {
  const parts = [
    `${count(checked.length, 'model')} checked`,
    count(findings.length, 'problem'),
    count(warnings.length, 'warning'),
    `${skipped.length} not checked`,
  ];
  return `Summary: ${parts.join(', ')}. Found ${count(found.models, 'model file')} in ${count(found.projects, 'project')} using mongoose. Old code is commit ${base.slice(0, SHORT_COMMIT)}.`;
}

// `strict` fails when any model could not be checked. `forPeople` leaves out the lines
// that GitHub and coding agents read.
function render(result, { accepted = false, strict = false, forPeople = false } = {}) {
  const verdict = verdictOf(result, { accepted, strict });
  const { findings, skipped, warnings, deleted, isNew, notes } = result;
  const lines = [
    `${verdict}: ${oneLine(headline(verdict, result))}`,
    ...findings.flatMap((finding, index) => describeFinding(finding, index + 1)),
    ...section('Warnings', warnings),
    ...section('Not checked', skipped.map(({ name, reason }) => `${name}: ${reason}`)),
    ...section('Notes', [
      ...isNew.map((name) => `${name} is new, so old code never reads it.`),
      ...deleted.map((file) => `${file} was deleted, so there are no new records to check.`),
      ...notes,
    ]),
  ];
  if (findings.length > 0 && !forPeople) {
    lines.push('', ...findings.slice(0, MAX_ANNOTATIONS).map((finding) => annotation(finding, accepted ? 'warning' : 'error')));
    lines.push(...findings.map((finding) => machineLine(finding, accepted)));
  }
  if (findings.length > 0) lines.push('', `How the two releases work: ${GUIDE}`);
  if (lines.length > 1) lines.push('');
  lines.push(summary(result));
  return { verdict, exitCode: EXIT[verdict], text: lines.join('\n') };
}

// The label is read from BACKSAFE_LABELS, a JSON list that the check gets from the
// pull request. Anything else counts as no label.
function isAccepted(labels) {
  try {
    const list = JSON.parse(labels ?? '[]');
    return Array.isArray(list) && list.includes(ACCEPT_LABEL);
  } catch {
    return false;
  }
}

module.exports = { ACCEPT_LABEL, EXIT, isAccepted, render };
