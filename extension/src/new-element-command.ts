// Authoring a first element should require only its own content — the
// editor/extension creation path. Mirrors the CLI's `transitrix new
// <goal|driver|constraint|requirement>` (`src/scaffold.ts`): the author
// supplies id + name (+ the one per-type required field) only, the
// admission record and lifecycle envelope are computed, not hand-typed.
// Reuses the same scaffold functions the CLI calls so the two paths cannot
// drift apart on what "computed" means.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { collectExistingCanonIds } from '../../src/scaffold.js';
import { isIsoDate } from '../../src/cli-parse.js';
import {
  gitUserName,
  scaffoldConstraintElement,
  scaffoldDriverElement,
  scaffoldGoalElement,
  scaffoldRequirementElement,
  writeScaffoldedElement,
  type ScaffoldOutcome,
} from '../../src/scaffold.js';

export const NEW_GOAL_ELEMENT_COMMAND = 'transitrixStudio.newGoalElement';
export const NEW_DRIVER_ELEMENT_COMMAND = 'transitrixStudio.newDriverElement';
export const NEW_CONSTRAINT_ELEMENT_COMMAND = 'transitrixStudio.newConstraintElement';
export const NEW_REQUIREMENT_ELEMENT_COMMAND = 'transitrixStudio.newRequirementElement';

export const NEW_APPLICATION_COMPONENT_COMMAND = 'transitrixStudio.newApplicationComponent';
export async function newApplicationComponentCommand(): Promise<void> {
  const root = resolveRoot();
  if (!root) return;
  const { readMethodologyVersion } = await import('../../src/methodology-version.js');
  if (readMethodologyVersion(root) !== 'application-composition-contract-1') throw new Error('Explicit candidate manifest selection required.');
  const common = await promptCommonFields(root, 'Application Component', 'Canonical component ID', 'APPLICATION_COMPONENT-1');
  if (!common) return;
  if (!common.name || !isIsoDate(common.validFrom)) throw new Error('Component name and calendar date are required.');
  if (!/^APPLICATION_COMPONENT-(?:[A-Za-z0-9]+-)*[1-9][0-9]*$/.test(common.id) || collectExistingCanonIds(root).has(common.id)) throw new Error('Invalid or duplicate component ID.');
  const folder = path.join(root, 'canon/elements/03_application/application-components');
  const file = path.join(folder, `${common.id}.yaml`);
  mkdirSync(folder, { recursive: true });
  // Parentless creation is a proposal, not fabricated passing admission.
  writeFileSync(file, `notation: application-component
id: ${common.id}
name: ${JSON.stringify(common.name)}
zone: canon
admission_state: proposed
proposed_at: "${todayIso()}"
proposed_by: transitrix-studio
gate_checks:
  uniqueness: pending_review
  consistency: pending_review
  completeness: pending_review
valid_from: "${common.validFrom}"
valid_to: null
`, { encoding: 'utf8', flag: 'wx' });
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Resolves the adopter repo root, or reports the error and returns
 *  undefined — the shared precondition every `new <type>` command starts
 *  with. */
function resolveRoot(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    vscode.window.showErrorMessage('Transitrix: open a repository folder to create a new element.');
    return undefined;
  }
  return folder.uri.fsPath;
}

/** Prompts for id, name, admitted_by and valid_from — the fields every element
 *  type requires, in the same order and with the same fallback-to-`git config
 *  user.name` behaviour. Returns undefined if the author cancelled or no
 *  admitted_by identity is available.
 *
 *  `valid_from` is prompted pre-filled with today rather than filled silently:
 *  it is the one envelope date an author may legitimately know to be earlier or
 *  later than the day they create the file, and a pre-filled box is how they
 *  find that out without reading the contract. Accepting it is one keypress.
 *  `admitted_at` is deliberately not offered — it records when admission
 *  actually happened, so an author-set value would falsify the admission
 *  record; the CLI takes the same split. */
async function promptCommonFields(
  root: string,
  label: string,
  idPrompt: string,
  idPlaceholder: string,
): Promise<{ id: string; name: string; admittedBy: string; validFrom: string } | undefined> {
  const id = await vscode.window.showInputBox({
    title: `New ${label} — id`,
    prompt: idPrompt,
    placeHolder: idPlaceholder,
    ignoreFocusOut: true,
  });
  if (!id) return undefined;

  const name = await vscode.window.showInputBox({
    title: `New ${label} — name`,
    prompt: 'Human-readable name',
    ignoreFocusOut: true,
  });
  if (!name) return undefined;

  const admittedBy =
    gitUserName(root) ??
    (await vscode.window.showInputBox({
      title: `New ${label} — admitted_by`,
      prompt: '`git config user.name` is not set — enter the name to record as admitted_by',
      ignoreFocusOut: true,
    }));
  if (!admittedBy) {
    vscode.window.showErrorMessage(
      'Transitrix: no admitted_by identity available — set `git config user.name` or enter a name.',
    );
    return undefined;
  }

  const validFrom = await vscode.window.showInputBox({
    title: `New ${label} — valid_from`,
    prompt: 'Date the element starts being true (CONTRACT.md §7). Defaults to today.',
    value: todayIso(),
    ignoreFocusOut: true,
    validateInput: (v) =>
      isIsoDate(v.trim()) ? undefined : 'Enter a calendar date in YYYY-MM-DD form (CONTRACT.md §4).',
  });
  if (!validFrom) return undefined;

  return { id: id.trim(), name: name.trim(), admittedBy, validFrom: validFrom.trim() };
}

/** Writes a successful scaffold outcome and opens it, or reports the
 *  gate-check failures — the shared tail every `new <type>` command ends
 *  with. */
async function finishScaffold(root: string, outcome: ScaffoldOutcome): Promise<void> {
  if (!outcome.ok) {
    vscode.window.showErrorMessage(`Transitrix: cannot scaffold this element:\n${outcome.errors.join('\n')}`);
    return;
  }

  const absPath = writeScaffoldedElement(root, outcome);
  const doc = await vscode.workspace.openTextDocument(absPath);
  await vscode.window.showTextDocument(doc);
  vscode.window.showInformationMessage(
    `Transitrix: wrote ${path.relative(root, absPath).replace(/\\/g, '/')} — filled envelope fields: ${outcome.filled.join(', ')}`,
  );
}

export async function newGoalElementCommand(): Promise<void> {
  // Reuse the contributed New Goal Element palette entry: the candidate
  // command must be reachable without requiring a command-ID invocation.
  const kind = await vscode.window.showQuickPick([
    { label: 'Goal', description: 'Create a motivation-layer goal' },
    { label: 'Application Component', description: 'Application composition contract 1 candidate only' },
  ], { title: 'New Transitrix Element', placeHolder: 'Select the element to create' });
  if (!kind) return;
  if (kind.label === 'Application Component') {
    await newApplicationComponentCommand();
    return;
  }

  const root = resolveRoot();
  if (!root) return;

  const common = await promptCommonFields(root, 'Goal', 'Canonical id (GOAL-[<middle>-]<INTEGER>)', 'GOAL-042');
  if (!common) return;

  const outcome = scaffoldGoalElement({ root, ...common, today: todayIso() });
  await finishScaffold(root, outcome);
}

export async function newDriverElementCommand(): Promise<void> {
  const root = resolveRoot();
  if (!root) return;

  const common = await promptCommonFields(root, 'Driver', 'Canonical id (DRIVER-[<middle>-]<INTEGER>)', 'DRIVER-042');
  if (!common) return;

  const outcome = scaffoldDriverElement({ root, ...common, today: todayIso() });
  await finishScaffold(root, outcome);
}

export async function newConstraintElementCommand(): Promise<void> {
  const root = resolveRoot();
  if (!root) return;

  const common = await promptCommonFields(
    root,
    'Constraint',
    'Canonical id (CONSTRAINT-[<middle>-]<INTEGER>)',
    'CONSTRAINT-042',
  );
  if (!common) return;

  const statement = await vscode.window.showInputBox({
    title: 'New Constraint — statement',
    prompt: 'The normative restriction sentence',
    ignoreFocusOut: true,
  });
  if (!statement) return;

  const outcome = scaffoldConstraintElement({ root, ...common, today: todayIso(), statement: statement.trim() });
  await finishScaffold(root, outcome);
}

export async function newRequirementElementCommand(): Promise<void> {
  const root = resolveRoot();
  if (!root) return;

  const common = await promptCommonFields(
    root,
    'Requirement',
    'Canonical id (REQUIREMENT-[<middle>-]<INTEGER>)',
    'REQUIREMENT-042',
  );
  if (!common) return;

  const description = await vscode.window.showInputBox({
    title: 'New Requirement — description',
    prompt: 'The obligation, its scope, and its conditions',
    ignoreFocusOut: true,
  });
  if (!description) return;

  const outcome = scaffoldRequirementElement({ root, ...common, today: todayIso(), description: description.trim() });
  await finishScaffold(root, outcome);
}
