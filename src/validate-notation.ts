import { dirname } from 'node:path';
import { readMethodologySelection } from './methodology-version.js';
// File-scope validation for diagram notations.
// Group C (compliance suite): #518 Phase C1–C2.
//
// The VS Code preview renders its red error block from per-notation validators
// in @transitrix/diagrams. This module exposes those same validators to the CLI
// so `transitrix validate <file> --json` emits the SAME findings an adopter
// currently copies out of the preview by hand — letting an agent run a closed
// validate → fix → validate loop with no human relaying errors.
//
// Separate module — like repo-validate.ts / export-compliance.ts — because it
// imports @transitrix/diagrams *source*, which the rootDir-restricted emit build
// (tsconfig.build.json) cannot emit. It is type-checked by `npm run compile`,
// loaded by cli.ts via a runtime dynamic import (tsx in dev), and bundled into
// the slim CLI package by scripts/build-cli-package.mjs.
//
// The per-notation validators themselves — which package function to call, any
// options-forwarding glue, and whether the notation has a canonical view
// extension or a compliance-sweep directory — live one file per notation under
// `src/validators/`, discovered by `notation-registry.ts`. This module only
// holds the dispatch that's the same for every notation: parsing, key
// resolution, and shaping the result.

import yaml from 'js-yaml';
import type { ValidationReport, ValidationFinding } from './validator-types.js';
import { coerceDatesToIsoStrings } from '@transitrix/diagrams/yaml-normalize.js';
import { isCodexDoc } from '@transitrix/diagrams/codex/validate.js';
import { CODEX_ARTEFACT_TYPES } from '@transitrix/diagrams/codex/types.js';
import { typeOfId } from '@transitrix/diagrams/typed-id.js';
import { validateStandalone } from '@transitrix/diagrams/standalone/validate.js';
import {
  VALIDATOR_REGISTRATIONS,
  type NotationValidator,
  type ValidateNotationOptions,
} from './notation-registry.js';

export type { ValidateNotationOptions } from './notation-registry.js';

const VALIDATORS: Record<string, NotationValidator> = Object.fromEntries(
  VALIDATOR_REGISTRATIONS.map((r) => [r.notation, r.validator]),
);

// HQ #1308 candidate; released methodology pins do not select it.
// Candidate dispatch does not extend the discovered released registry.
// Keep FILE_VALIDATABLE_NOTATIONS a faithful projection of that registry.
const validateApplicationComponent: NotationValidator = (data, options = {}) => {
  if (!options.compositionContract1 && options.methodologyVersion !== 'application-composition-contract-1') return {
    valid: true, errors: [], warnings: [{ code: 'NOTATION-SKIP-001',
      message: 'application-component requires explicit application_composition_contract: 1 selection; unvalidated.' }],
  };
  return validateStandalone('application-component', data, options);
};

/** Notation field values the CLI can validate per file. */
export const FILE_VALIDATABLE_NOTATIONS: readonly string[] = Object.keys(VALIDATORS);

/** View notations whose on-disk suffix is `.<notation>.transitrix.yaml`.
 *  Element notations (requirement, constraint, assertion) use typed-id filenames instead. */
export const NOTATIONS_WITH_CANONICAL_VIEW_EXTENSION: readonly string[] = VALIDATOR_REGISTRATIONS
  .filter((r) => r.canonicalViewExtension)
  .map((r) => r.notation);

/** Canonical file extensions the validate command accepts without `--ext`. */
export const CANONICAL_NOTATION_FILE_EXTENSIONS: readonly string[] =
  NOTATIONS_WITH_CANONICAL_VIEW_EXTENSION.map((n) => `.${n}.transitrix.yaml`);

/** Return the notation inferred from the file's canonical extension (e.g.
 *  `foo.dgca.transitrix.yaml` → `"dgca"`), or `undefined` for non-canonical
 *  names. Used by the validate command to give a helpful error when a canonical
 *  extension file is missing its `notation:` field. */
export function inferNotationFromFilename(filePath: string): string | undefined {
  if (/\.history\.ya?ml$/i.test(filePath)) return 'history';
  const lower = filePath.replace(/\\/g, '/').toLowerCase();
  for (const notation of NOTATIONS_WITH_CANONICAL_VIEW_EXTENSION) {
    if (lower.endsWith(`.${notation}.transitrix.yaml`)) return notation;
  }
  const base = lower.split('/').pop() ?? lower;
  if (/^application_component-.*\.ya?ml$/.test(base)) return 'application-component';
  if (base.startsWith('requirement-') && base.endsWith('.yaml')) return 'requirement';
  if (base.startsWith('constraint-') && base.endsWith('.yaml')) return 'constraint';
  if (base.startsWith('assertion-') && base.endsWith('.yaml')) return 'assertion';
  if (base.startsWith('verification-') && base.endsWith('.yaml')) return 'verification';
  if (base.startsWith('risk-') && base.endsWith('.yaml')) return 'risk';
  if (base.startsWith('metric-') && base.endsWith('.yaml')) return 'metric';
  if (base.startsWith('need-') && base.endsWith('.yaml')) return 'need';
  if (base.startsWith('validation-') && base.endsWith('.yaml')) return 'validation';
  const rawBase = (filePath.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.ya?ml$/i, '');
  const idType = typeOfId(rawBase);
  if (idType && (CODEX_ARTEFACT_TYPES as readonly string[]).includes(idType)) return 'codex';
  return undefined;
}

/** True when `transitrix validate <file>` has a per-notation validator for this
 *  notation — i.e. it can reproduce the preview's error block. */
export function isFileValidatableNotation(notation: string): boolean {
  return notation === 'application-component'
    || Object.prototype.hasOwnProperty.call(VALIDATORS, notation);
}

/** Notation short names the methodology registers (element TYPE short names —
 *  `ELEMENT_PRIMITIVES.md` §4 — and native view notations — `architecture/
 *  notations.md` §2, hub canon) that have no file-scope CLI validator wired
 *  under `src/validators/` yet. Combined with `FILE_VALIDATABLE_NOTATIONS`
 *  below, this is the full registered short-name list HDR-002 checks a
 *  `notation:` value against — update it when methodology registers a new
 *  short name with no CLI validator of its own. */
const REGISTERED_NOT_YET_VALIDATABLE_NOTATIONS: readonly string[] = [
  // Element TYPE short names with no standalone-file CLI validator yet.
  'rule',
  'registry', 'application', 'release', 'business-object', 'equipment',
  'term', 'step', 'goal',
  // Native view notations with no file-scope CLI validator of their own —
  // 'bpmn' is dispatched through the separate BPMN/IR path (cli.ts special-
  // cases it ahead of this registry) rather than through VALIDATORS.
  'bpmn', 'actions-tree',
];

/** True when `notation` is a value the methodology spec registers as a
 *  notation short name — whether or not the CLI has a file-scope validator
 *  for it yet. HDR-002 rejects any other value as unregistered. */
export function isRegisteredNotation(notation: string): boolean {
  return (
    isFileValidatableNotation(notation)
    || REGISTERED_NOT_YET_VALIDATABLE_NOTATIONS.includes(notation)
  );
}

/** Read the `notation:` field from parsed YAML data, if present. */
export function notationOf(data: unknown): string | undefined {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const n = (data as Record<string, unknown>).notation;
    if (typeof n === 'string') return n;
  }
  return undefined;
}

/** Resolve the validator dispatch key: explicit `notation:` wins; codex artefacts
 *  are keyed as `codex` when `zone: codex`. */
export function resolveValidatorKey(data: unknown): string | undefined {
  const notation = notationOf(data);
  if (notation && isFileValidatableNotation(notation)) return notation;
  if (!notation && data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    if (d.zone === 'field' && (d.type === 'DRAFT' || d.type === 'OBSERVATION')) return d.type.toLowerCase();
  }
  if (isCodexDoc(data)) return 'codex';
  return notation;
}

/** Parse + date-coerce a YAML string exactly as the previews do, so validator
 *  input — and therefore findings — match the preview. Throws on a YAML syntax
 *  error (the caller maps that to a parse-error report). */
export function loadNotationYaml(text: string): unknown {
  const data = yaml.load(text) as unknown;
  // Relation lifecycle dates must be quoted strings. Preserve YAML timestamps
  // here so the file validator can reject them instead of silently coercing.
  if (notationOf(data) === 'relation') return data;
  return coerceDatesToIsoStrings(data);
}

/** Run the per-notation validator and shape its result as a ValidationReport, so
 *  the CLI prints/serialises notation findings through the same path as BPMN
 *  validation. `notation` must be one isFileValidatableNotation() accepts. */
export function validateNotationDoc(
  notation: string,
  data: unknown,
  options: ValidateNotationOptions = {},
): ValidationReport {
  const validator = notation === 'application-component'
    ? validateApplicationComponent
    : VALIDATORS[notation];
  const selection = options.filePath && (options.methodologyVersion === undefined || options.compositionContract1 === undefined)
    ? readMethodologySelection(dirname(options.filePath)) : undefined;
  const result = validator(data, {
    ...options,
    methodologyVersion: options.methodologyVersion ?? selection?.methodologyVersion,
    compositionContract1: options.compositionContract1 ?? selection?.compositionContract1,
  });
  const findings: ValidationFinding[] = [
    ...result.errors.map(
      (e): ValidationFinding => ({ ruleId: e.code, severity: 'error', message: e.code === 'SCHEMA_INVALID' ? `${options.filePath ?? notation}: ${notation}: ${e.message}` : e.message }),
    ),
    ...result.warnings.map(
      (w): ValidationFinding => ({ ruleId: w.code, severity: 'warning', message: w.message }),
    ),
  ];
  return {
    isValid: result.valid,
    findings,
    summary: {
      errorCount: findings.filter((f) => f.severity === 'error').length,
      warningCount: findings.filter((f) => f.severity === 'warning').length,
      infoCount: 0,
    },
  };
}
