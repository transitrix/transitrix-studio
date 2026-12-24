import { isoDate } from '@transitrix/diagrams/standalone/validate.js';
import { isRecognizedRelationKind } from './validators/relation.js';
import { resolveCapabilityAttributes } from '@transitrix/diagrams/capability-map/resolve-maturity.js';
import { collectStrategyCoverageObservations } from '@transitrix/diagrams/repo-validate/check-strategy-chain.js';
import { readMethodologySelection } from './methodology-version.js';
// `transitrix validate --scope=repo` handler (vkgeorgia/transitrix-studio#141).
//
// Lives in its own module — separate from cli.ts — because it imports the
// repo-scope validator from `@transitrix/diagrams` *source*. The root emit build
// (`tsconfig.build.json`, `rootDir: src`) cannot emit files outside `src/`, so
// this module is excluded there and loaded by cli.ts via a runtime dynamic
// import (same pattern as export-compliance.ts). It is still type-checked by
// `npm run compile` (the root program has no rootDir restriction).
//
// The filesystem walk lives here (IO); the checks live in the pure
// `validateRepoModel` so they stay testable and shared.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import yaml from 'js-yaml';
import { coerceDatesToIsoStrings } from '@transitrix/diagrams/yaml-normalize.js';
import {
  checkSuspicion,
  parseMigrationManifest,
  type MigrationManifest,
} from '@transitrix/diagrams/link-suspicion.js';
import {
  validateRepoModel,
  resolveRepoModel,
  type RepoDoc,
  type RepoFinding,
  type RepoModelInput,
  type ResolvedRepoModel,
} from '@transitrix/diagrams/repo-validate';
import { collectInEffectProcessParentEdges } from '@transitrix/diagrams/repo-validate/check-process-parent.js';
import {
  buildComplianceScan,
  buildComplianceIndex,
  buildGapReport,
  buildImpactMatrix,
  buildCoverageMatrix,
  collectImpactViewResolutionFindings,
  collectCoverageViewResolutionFindings,
  parseImpactViewConfig,
  parseCoverageMetricConfig,
  type ComplianceScanResult,
  type ScannedYamlDoc,
} from '@transitrix/diagrams/compliance';
import { resolveAction, isActionViewDoc } from '@transitrix/diagrams/activities';
import { resolveFGCA, isFGCAViewDoc } from '@transitrix/diagrams/fgca';
// Deep import, not the `@transitrix/diagrams/goals` barrel like the two
// imports above: that barrel also re-exports the React GoalTreeView
// component, which pulls in reactflow's CSS import and crashes this
// plain-Node CLI process (ERR_UNKNOWN_FILE_EXTENSION on the bare .css
// specifier). See the identical note in cli.ts.
import { resolveGoals, isGoalsViewDoc } from '@transitrix/diagrams/goals/resolver.js';
import {
  validateNotationDoc,
  isFileValidatableNotation,
  notationOf,
  resolveValidatorKey,
  loadNotationYaml,
} from './validate-notation.js';
import { VALIDATOR_REGISTRATIONS, type ComplianceSweepDir } from './notation-registry.js';
import {
  isDocumentSourcePath,
  validateDocumentSource,
} from './validate-document-source.js';
import { parseYamlToIr } from './parser.js';
import { validateProcess } from './validator.js';

/** Directory segments that are tooling/scaffolding, never canon content.
 *  Mirrors lint.py, which skips `.templates/` and `.validators/`. */
const SKIP_SEGMENTS = new Set(['node_modules', '.templates', '.validators', '.git']);

/** Where the document-source walk looks: the three zone folders plus
 *  root-level views/ (normative layout), the legacy canon/views/ path,
 *  and the repository's own top level (`null`). Wide enough that a `.ttrs`
 *  file put somewhere other than its registered folder is still found —
 *  that is the whole point of the placement check — and narrow enough that
 *  a repository's test fixtures and documentation are not mistaken for
 *  model content. */
const DOCUMENT_SOURCE_SEARCH_ROOTS: ReadonlyArray<string | null> = [
  null,
  'canon',
  'field',
  'codex',
  'views',
  path.join('canon', 'views'),
];

function segments(rel: string): string[] {
  return rel.split(/[\\/]/);
}

function isYaml(rel: string): boolean {
  return /\.ya?ml$/i.test(rel);
}

function shouldSkip(rel: string): boolean {
  return segments(rel).some((s) => SKIP_SEGMENTS.has(s));
}

/** Read + parse one YAML file into a RepoDoc, capturing parse errors. */
function readDoc(root: string, rel: string): RepoDoc {
  try {
    // js-yaml parses a bare (unquoted) ISO date scalar into a native Date,
    // not a string — coerce it back, same as every other YAML entry point in
    // this codebase (loadNotationYaml, extension/src/canon-loader.ts's
    // loadCanon), so a canon element's valid_from/valid_to/start_date/etc.
    // authored unquoted doesn't silently fail the resolvers' `typeof v ===
    // 'string'` checks (e.g. view_config.scope.valid_at filtering).
    const parsed = coerceDatesToIsoStrings(yaml.load(readFileSync(path.join(root, rel), 'utf-8')));
    const data =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    return { path: rel.replace(/\\/g, '/'), data };
  } catch (e) {
    const err = e as Error;
    return { path: rel.replace(/\\/g, '/'), data: null, parseError: err.message };
  }
}

/** Collect parsed YAML docs under `<root>/<zoneRelDir>/**` — used for the
 *  endpoint zones (`canon/assertions`, `canon/verifications`,
 *  `canon/validations`) that `RepoModelInput` doesn't carry (it only
 *  partitions `elements`/`relations`, per lint.py parity above). */
function loadZoneDocs(root: string, zoneRelDir: string): RepoDoc[] {
  const docs: RepoDoc[] = [];
  let entries: string[] = [];
  try {
    entries = modelPaths(root, zoneRelDir).paths.map(p => path.relative(zoneRelDir, p));
  } catch {
    return docs;
  }
  for (const rel of entries) {
    if (typeof rel !== 'string' || !isYaml(rel)) continue;
    docs.push(readDoc(root, path.join(zoneRelDir, rel)));
  }
  return docs;
}

/** Collect canon docs under `<root>/canon/<zone>/**` exactly as lint.py globs
 *  them: elements from `canon/elements/**`, relations from `canon/relations/**`.
 *  Partitioning by zone (not by `notation`) keeps parity with the reference
 *  linter's element/relation universe.
 *
 *  Known gap: unlike `extension/src/canon-loader.ts`'s `loadCanon` (used by
 *  the VS Code previews), this has no fallback for ACTION elements kept
 *  under the legacy `canon/views/activities/**` location — a repo using that
 *  fallback resolves a smaller `actions[]` set here than in the preview for
 *  the same `view_config` scope. Not fixed yet; canonical elements belong
 *  under `canon/elements/**` regardless. */
export function loadRepoModel(root: string): RepoModelInput {
  const elements: RepoDoc[] = [];
  const relations: RepoDoc[] = [];

  let entries: string[] = [];
  try {
    entries = modelPaths(root, 'canon').paths.map(p => path.relative('canon', p));
  } catch {
    return { elements, relations, ...readMethodologySelection(root) };
  }

  for (const rel of entries) {
    if (typeof rel !== 'string' || !isYaml(rel)) continue;
    const segs = segments(rel);
    const zone = segs[0]; // first segment under canon/
    const fullRel = path.join('canon', rel);
    if (zone === 'elements') {
      elements.push(readDoc(root, fullRel));
    } else if (zone === 'relations') {
      relations.push(readDoc(root, fullRel));
    }
  }

  return { elements, relations, ...readMethodologySelection(root) };
}

/** A per-file notation finding from sweeping canon/views/**
 *  (Phase A.2). Unlike the frozen `RepoFinding` (canon cross-references),
 *  this carries the file, notation, and rule code an agent needs to fix it. */
export interface ViewFinding {
  /** Source file path, relative to the scanned root. */
  file: string;
  /** The document's `notation:` field — '' for a YAML syntax error. */
  notation: string;
  /** The validator rule code, e.g. 'GOALS-002'. 'YAML' for a parse failure. */
  ruleId: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

/** Combined repo-scope result: canon cross-reference findings plus per-file
 *  notation findings from canon/views/**, and the view files skipped because
 *  their notation has no single-file validator (aggregate views like
 *  compliance-impact / coverage-metric). */
export interface RepoScopeResult {
  observations?: ReturnType<typeof collectStrategyCoverageObservations>;
  canon: RepoFinding[];
  views: ViewFinding[];
  /** Per-file codex artefact findings from `codex/**` (#518 Phase C2). */
  codex: ViewFinding[];
  /** REQUIREMENT / ASSERTION element files validated with the repo catalogue (#518 C3). */
  compliance: ViewFinding[];
  /** Link suspicion + agreement lapse (CONTRACT.md §16) — always `severity:
   *  'warning'`, informational only; never affects `repoScopeHasErrors`. */
  linkSuspicion: ViewFinding[];
  skipped: Array<{ file: string; notation: string }>;
  coverage?: RepoCoverage;
}

export interface RepoValidateContext {
  methodologyVersion?: string;
  compositionContract1?: boolean;
  catalog: ComplianceScanResult['catalog'];
  complianceCanon: ComplianceScanResult['complianceCanon'];
  pathById: ComplianceScanResult['pathById'];
}

export interface RepoCoverage {
  discovered: number;
  read: number;
  validated: number;
  unvalidated: number;
  failed: number;
  files: Array<{
    file: string;
    notation: string;
    read: boolean;
    status: 'validated' | 'unvalidated' | 'failed';
  }>;
  excluded: Array<{ path: string; reason: string }>;
}

/** Enumerate before dispatch; a nested manifest starts an independent catalogue. */
function modelPaths(root: string, zone: string): {
  paths: string[];
  excluded: RepoCoverage['excluded'];
  findings: ViewFinding[];
} {
  const paths: string[] = [];
  const excluded: RepoCoverage['excluded'] = [];
  const findings: ViewFinding[] = [];
  const wholeZone = /^(canon|field|codex)(\/|$)/.test(zone);
  function visit(rel: string): void {
    if (!wholeZone && shouldSkip(rel)) {
      excluded.push({ path: rel, reason: 'tooling or template directory' });
      return;
    }
    if (existsSync(path.join(root, rel, 'transitrix.yaml'))) {
      excluded.push({ path: rel, reason: 'independent catalogue (transitrix.yaml)' });
      return;
    }
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (wholeZone || isYaml(child) || /\.ttrs$|\.trs$/i.test(child)) {
        if (entry.isFile() && entry.name === '.gitkeep' && lstatSync(path.join(root, child)).size === 0) {
          excluded.push({ path: child, reason: 'zero-byte regular .gitkeep placeholder' });
        } else if (/^codex\/(?:[^/]+\/)*sources\//.test(child)) {
          try {
            if (hasAdmission(readFileSync(path.join(root, child), 'utf-8'))) {
              findings.push({ file: child, notation: '', ruleId: 'ADMIT-012', severity: 'error',
                message: 'Admission records are not permitted in codex sources archival material.' });
            }
            excluded.push({ path: child, reason: 'codex sources archival material' });
          } catch {
            paths.push(child); // A failed read must remain observable.
          }
        } else paths.push(child);
      }
    }
  }
  const parts = zone.split('/');
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    if (existsSync(path.join(root, ancestor, 'transitrix.yaml'))) {
      return { paths, findings, excluded: [{ path: ancestor, reason: 'independent catalogue (transitrix.yaml)' }] };
    }
  }
  if (existsSync(path.join(root, zone))) visit(zone);
  return { paths: paths.sort(), excluded, findings };
}

/** Admission metadata can accompany an unsupported format as YAML front matter. */
function hasAdmission(text: string): boolean {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  try {
    return yaml.loadAll(frontMatter ? frontMatter[1] : text).some(doc =>
      doc && typeof doc === 'object' && !Array.isArray(doc)
      && ('zone' in doc || 'admitted_at' in doc || 'admitted_by' in doc || 'admission' in doc));
  } catch {
    return false;
  }
}

function unvalidatedFinding(file: string, notation: string): ViewFinding {
  return {
    file, notation, ruleId: 'NOTATION-SKIP-001', severity: 'warning',
    message: `Notation "${notation || 'undetermined'}" has no applicable validator in this scope; file is unvalidated.`,
  };
}

function discoverModelFiles(root: string): ReturnType<typeof modelPaths> {
  const excluded: RepoCoverage['excluded'] = [];
  const findings: ViewFinding[] = [];
  const paths = new Set<string>();
  for (const zone of ['canon', 'views', 'codex', 'field']) {
    const inventory = modelPaths(root, zone);
    for (const file of inventory.paths) paths.add(file);
    excluded.push(...inventory.excluded);
    findings.push(...inventory.findings);
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && /\.transitrix\.ya?ml$|\.ttrs$|\.trs$/i.test(entry.name)) paths.add(entry.name);
  }
  return { paths: [...paths].sort(), excluded, findings };
}

/** Account for every model path, including field primitives and missing headers.
 * Existing sweeps remain responsible for their rules; only uncovered standalone
 * validators are dispatched here. A syntax check alone never earns validation. */
function completeRepoCoverage(
  root: string, result: RepoScopeResult, ctx: RepoValidateContext,
  inventory: ReturnType<typeof discoverModelFiles>,
): RepoCoverage {
  const coverage: RepoCoverage = {
    discovered: 0, read: 0, validated: 0, unvalidated: 0, failed: 0, files: [], excluded: inventory.excluded,
  };
  const sweeps = complianceSweepPlan();
  const documents = new Map<string, Record<string, unknown>>();
  for (const [id, file] of ctx.pathById) {
    try {
      const data = loadNotationYaml(readFileSync(path.join(root, file), 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) documents.set(id, data as Record<string, unknown>);
    } catch { /* Parse and read failures remain in the normal coverage inventory. */ }
  }
  result.views.push(...inventory.findings);
  const fieldIds = new Map<string, string>();
  const organizations: Array<{ file: string; id: string; from: string; to: string | null }> = [];
  for (const file of inventory.paths) {
    const record: RepoCoverage['files'][number] = { file, notation: '', read: false, status: 'failed' };
    coverage.files.push(record);
    try {
      const text = readFileSync(path.join(root, file), 'utf-8');
      record.read = true;
      if (!isYaml(file) && !/\.ttrs$|\.trs$/i.test(file)) {
        const admitted = hasAdmission(text);
        record.status = 'unvalidated';
        result.views.push({ file, notation: '', ruleId: admitted ? 'ZONE-003' : 'ZONE-001',
          severity: admitted || !file.startsWith('codex/') ? 'error' : 'warning',
          message: admitted ? 'Admitted file uses an unsupported format.' : 'Zone file has no admission record or applicable validator.',
        });
        continue;
      }
      if (/\.ttrs$|\.trs$/i.test(file)) {
        record.notation = 'documents';
        record.status = 'validated'; // runDocumentSourceValidate dispatches these paths.
        continue;
      }
      const data = loadNotationYaml(text);
      if (data == null && /^(canon|field|codex)\//.test(file)) {
        result.views.push({ file, notation: '', ruleId: 'ZONE-002', severity: 'error',
          message: 'Model YAML must contain a document; only a zero-byte regular .gitkeep is placeholder metadata.' });
        continue;
      }
      if (file.startsWith('field/') && data && typeof data === 'object' && !Array.isArray(data)) {
        const id = (data as Record<string, unknown>).id;
        if (typeof id === 'string') {
          const previous = fieldIds.get(id);
          if (previous) result.views.push({file, notation: resolveValidatorKey(data) ?? '', ruleId:'SCHEMA_INVALID', severity:'error', message:`Field identity: id: expected unique ID; actual ${id} also occurs in ${previous}.`});
          else fieldIds.set(id, file);
        }
      }
      const notation = /\.history\.ya?ml$/i.test(file) ? 'history' : resolveValidatorKey(data) ?? '';
      record.notation = notation;
      if (notation === 'organization' && file.startsWith('canon/') && data && typeof data === 'object' && !Array.isArray(data)) {
        const d = data as Record<string, unknown>;
        if (typeof d.id === 'string' && isoDate(d.valid_from)
          && (d.valid_to === null || isoDate(d.valid_to))
          && (d.valid_to === null || d.valid_from <= d.valid_to)) {
          for (const previous of organizations) {
            if (previous.id !== d.id && (previous.to === null || d.valid_from <= previous.to)
              && (d.valid_to === null || previous.from <= d.valid_to)) {
              result.views.push({ file, notation, ruleId: 'ORG-001', severity: 'error',
                message: `ORGANIZATION ${d.id} overlaps ${previous.id} (${previous.file}); validity endpoints are inclusive.` });
            }
          }
          organizations.push({ file, id: d.id, from: d.valid_from, to: d.valid_to });
        }
      }
      const inViews = file.startsWith('views/') || file.startsWith('canon/views/');
      const inElements = file.startsWith('canon/elements/');
      const swept = [...sweeps].some(([dir, notations]) =>
        file.startsWith(`canon/${dir}/`) && notations.has(notation));
      const canonChecked = (inElements && ['goal', 'action', 'activity'].includes(notation))
        || (file.startsWith('canon/relations/') && notation === 'relation');
      if (file.startsWith('canon/relations/') && notation === 'relation') {
        const kind = (data as Record<string, unknown>).type;
        // The selected candidate has a delegated repo check, not a released
        // file-validator kind. Keep its existing coverage and diagnostics.
        const compositionChecked = kind === 'composition'
          && (ctx.compositionContract1 || ctx.methodologyVersion === 'application-composition-contract-1');
        if (!isRecognizedRelationKind(kind) && !compositionChecked) {
          record.status = 'unvalidated';
          result.skipped.push({ file, notation });
          result.views.push({
            ...unvalidatedFinding(file, notation),
            message: `Relation kind ${JSON.stringify(kind) ?? '(missing)'} has no applicable validator in this scope; file is unvalidated.`,
          });
          continue;
        }
      }
      if (inViews) {
        record.status = result.views.some(f => f.file === file && f.ruleId === 'PARSE')
          ? 'failed' : (result.skipped.some(s => s.file === file) || result.views.some(f => f.file === file && f.ruleId === 'NOTATION-SKIP-001')) ? 'unvalidated' : 'validated';
      } else if (swept || canonChecked || (file.startsWith('codex/') && notation === 'codex')) {
        record.status = 'validated';
      } else {
        const standalone = notation === 'application-component' || VALIDATOR_REGISTRATIONS.find(r => r.notation === notation && !r.canonicalViewExtension);
        if (standalone) {
          for (const finding of validateNotationDoc(notation, data, { catalog: ctx.catalog, documents, filePath: file, methodologyVersion: ctx.methodologyVersion, compositionContract1: ctx.compositionContract1 }).findings) {
            result.views.push({ file, notation, ...finding });
          }
          record.status = result.views.some(f => f.file === file && f.ruleId === 'NOTATION-SKIP-001') ? 'unvalidated' : 'validated';
        } else {
          record.status = 'unvalidated';
        }
      }
      if (record.status === 'unvalidated' && !result.skipped.some(s => s.file === file)) {
        result.skipped.push({ file, notation });
        if (!result.views.some(f => f.file === file && f.ruleId === 'NOTATION-SKIP-001')) result.views.push(unvalidatedFinding(file, notation));
      }
    } catch (e) {
      record.status = 'failed';
      if (!result.views.some(f => f.file === file && f.ruleId === 'YAML')) {
        result.views.push({ file, notation: record.notation, ruleId: 'YAML', severity: 'error', message: (e as Error).message });
      }
    }
  }
  coverage.discovered = coverage.files.length;
  for (const record of coverage.files) {
    if (record.read) coverage.read++;
    coverage[record.status]++;
  }
  return coverage;
}

/** Collect parsed YAML under `<root>/canon/**` and `<root>/codex/**` for the
 *  compliance catalogue (#518 Phase C3). */
export function loadComplianceYamlDocs(root: string): ScannedYamlDoc[] {
  const docs: ScannedYamlDoc[] = [];
  for (const zone of ['canon', 'codex'] as const) {
    let entries: string[] = [];
    try {
      entries = modelPaths(root, zone).paths.map(p => path.relative(zone, p));
    } catch {
      continue;
    }
    for (const rel of entries) {
      if (typeof rel !== 'string' || !isYaml(rel)) continue;
      const fullRel = path.join(zone, rel).replace(/\\/g, '/');
      try {
        const text = readFileSync(path.join(root, fullRel), 'utf-8');
        docs.push({ path: fullRel, data: loadNotationYaml(text) });
      } catch {
        // YAML syntax errors are surfaced by the per-file validators.
        continue;
      }
    }
  }
  return docs;
}

/** Build the compliance projection + `CanonCatalog` from a repo root. */
export function buildRepoValidateContext(root: string): RepoValidateContext {
  const scan = buildComplianceScan(loadComplianceYamlDocs(root));
  return {
    catalog: scan.catalog,
    ...readMethodologySelection(root),
    complianceCanon: scan.complianceCanon,
    pathById: scan.pathById,
  };
}

/** Detect if a repo has both legacy `canon/views/` and normative `views/`
 *  layouts present. Returns the diagnostic code when both exist, or null
 *  when only one (or neither) is present. */
export function detectMixedViewsLayout(root: string): string | null {
  let hasLegacy = false;
  let hasNormative = false;
  try {
    readdirSync(path.join(root, 'canon', 'views'));
    hasLegacy = true;
  } catch {
    // Expected: legacy path may not exist
  }
  try {
    readdirSync(path.join(root, 'views'));
    hasNormative = true;
  } catch {
    // Expected: normative path may not exist
  }
  return hasLegacy && hasNormative ? 'MIX-001' : null;
}

/** Collect the raw text of every YAML doc under the normative `<root>/views/**`
 *  and legacy `<root>/canon/views/**` layouts. Both remain observable during
 *  migration; mixed layouts are reported separately as `MIX-001`.
 *  Exported for `impact.ts` (transitrix-hq#89), which needs the same raw
 *  per-file walk to classify each view document's resolvability without
 *  duplicating this directory walk. */
export function loadViewDocs(root: string): Array<{ path: string; text: string }> {
  const docs: Array<{ path: string; text: string }> = [];

  for (const viewsRoot of ['views', 'canon/views']) {
    for (const rel of modelPaths(root, viewsRoot).paths) {
      if (!isYaml(rel)) continue;
      try {
        docs.push({ path: rel, text: readFileSync(path.join(root, rel), 'utf-8') });
      } catch {
        // The repository inventory retains this path as a failed read.
      }
    }
  }
  return docs;
}

/** Collect every document source (and its `.trs` near-miss) across the model
 *  zones. Deliberately not scoped to `canon/views/documents/**`: a `.ttrs` file
 *  in the wrong folder is precisely what the placement half of the check exists
 *  to catch, and a walk scoped to the right folder would never see one.
 *  Exported for `impact.ts` (transitrix-hq#89), which needs the same walk to
 *  find `.ttrs` sources to check for staged-change coverage — it filters out
 *  the `.trs` near-miss itself, since that is never a parseable document. */
export function loadDocumentSources(root: string): Array<{ path: string; text: string }> {
  const docs: Array<{ path: string; text: string }> = [];
  const seen = new Set<string>();
  for (const zone of DOCUMENT_SOURCE_SEARCH_ROOTS) {
    let entries: string[] = [];
    try {
      // The repository's own top level is read shallowly: its subdirectories
      // are either a zone this loop covers in its own right, or not model
      // content at all.
      entries = zone === null ? readdirSync(root) : modelPaths(root, zone).paths.map(p => path.relative(zone, p));
    } catch {
      continue;
    }
    for (const rel of entries) {
      if (typeof rel !== 'string' || !isDocumentSourcePath(rel)) continue;
      const fullRel = (zone === null ? rel : path.join(zone, rel)).replace(/\\/g, '/');
      if (seen.has(fullRel)) continue;
      seen.add(fullRel);
      let text: string;
      try {
        text = readFileSync(path.join(root, fullRel), 'utf-8');
      } catch {
        continue;
      }
      docs.push({ path: fullRel, text });
    }
  }
  return docs;
}

/** Load `analytics/action-progress.ndjson` and parse it into a Map of action IDs
 *  to progress data (percent and computedAt). Returns an empty Map if the file does
 *  not exist or cannot be parsed. Each line is expected to be JSON with `id`, `percent`,
 *  and `computedAt` fields. */
export function loadActionProgressData(
  root: string,
): Map<string, { percent: number; computedAt: string }> {
  const progressData = new Map<string, { percent: number; computedAt: string }>();
  try {
    const analyticsPath = path.join(root, 'analytics', 'action-progress.ndjson');
    const text = readFileSync(analyticsPath, 'utf-8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.id === 'string' && typeof entry.percent === 'number' && typeof entry.computed_at === 'string') {
          progressData.set(entry.id, { percent: entry.percent, computedAt: entry.computed_at });
        }
      } catch {
        // Silently skip unparseable lines
      }
    }
  } catch {
    // File doesn't exist or cannot be read; return empty map
  }
  return progressData;
}

/** Check every `.ttrs` document source under `root` for extension, placement
 *  and filename/header kind agreement (CONTRACT.md §3 — `HDR-003`, `TTRS-013`).
 *
 *  Separate from `runViewValidate`: a document source is prose with directives,
 *  not a YAML mapping, so it carries no `notation:` field to dispatch on and
 *  never reaches the per-notation validators. Its findings still belong in the
 *  views channel — it is a view document. */
export function runDocumentSourceValidate(root: string): ViewFinding[] {
  const findings: ViewFinding[] = [];
  for (const doc of loadDocumentSources(root)) {
    for (const f of validateDocumentSource(doc.path, doc.text)) {
      // A document source has no `notation:` field of its own — kinds are not
      // notations. The view class it belongs to is what identifies it here.
      findings.push({ ...f, notation: 'documents' });
    }
  }
  return findings;
}

/** Validate every Group A notation file under canon/views/** or views/**
 *  with the same per-notation validator the VS Code preview uses, so a
 *  repo-scope run surfaces the per-file errors an adopter would otherwise
 *  read off each preview. Detects mixed layouts and reports the diagnostic. */
export function runViewValidate(
  root: string,
  ctx?: RepoValidateContext,
  preloadedModel?: RepoModelInput,
): {
  findings: ViewFinding[];
  skipped: Array<{ file: string; notation: string }>;
} {
  const findings: ViewFinding[] = [];
  const skipped: Array<{ file: string; notation: string }> = [];

  // Detect mixed layouts (both canon/views/ and views/ present)
  const mixedLayoutCode = detectMixedViewsLayout(root);
  if (mixedLayoutCode) {
    findings.push({
      file: 'views/',
      notation: 'layout',
      ruleId: mixedLayoutCode,
      severity: 'warning',
      message:
        'Repository contains both canon/views/ (legacy) and views/ (normative) layouts. ' +
        'Migrate all files to views/ and remove canon/views/. ' +
        'See CONTRACT.md §14 for the transition path.',
    });
  }
  // Canon elements/relations for projection-form resolution (dgca:
  // view_config.goals/factors/changes/activities; action: §4 of
  // 07-action.md; goals: §4 of 04-goals.md). Reuses `preloadedModel` when the
  // caller already walked canon/ (runRepoValidate does, for the canon
  // cross-reference checks) instead of walking it a second time; otherwise
  // loads lazily, at most once per run, only when a projection-form document
  // is actually encountered.
  let loadedModel: RepoModelInput | undefined;
  function ensureRepoModel(): RepoModelInput {
    if (!loadedModel) loadedModel = preloadedModel ?? loadRepoModel(root);
    return loadedModel;
  }
  let canonModel: { elements: unknown[]; relations: unknown[] } | undefined;
  function ensureCanonModel(): { elements: unknown[]; relations: unknown[] } {
    if (!canonModel) {
      const model = ensureRepoModel();
      canonModel = {
        elements: model.elements.map((d) => d.data).filter((d): d is Record<string, unknown> => d != null),
        relations: model.relations.map((d) => d.data).filter((d): d is Record<string, unknown> => d != null),
      };
    }
    return canonModel;
  }
  let progressData: Map<string, { percent: number; computedAt: string }> | undefined;
  function ensureProgressData(): Map<string, { percent: number; computedAt: string }> {
    if (!progressData) {
      progressData = loadActionProgressData(root);
    }
    return progressData;
  }
  for (const doc of loadViewDocs(root)) {
    let data: unknown;
    try {
      data = loadNotationYaml(doc.text);
    } catch (e) {
      findings.push({
        file: doc.path,
        notation: '',
        ruleId: 'YAML',
        severity: 'error',
        message: (e as Error).message,
      });
      continue;
    }
    const notation = notationOf(data);
    if (!notation) {
      findings.push(unvalidatedFinding(doc.path, ''));
      skipped.push({ file: doc.path, notation: '' });
      continue;
    }

    // BPMN flow files validate through the IR pipeline (same as file scope),
    // not the diagram-notation dispatch.
    if (notation === 'bpmn') {
      try {
        const report = validateProcess(parseYamlToIr(doc.text));
        for (const f of report.findings) {
          findings.push({
            file: doc.path,
            notation,
            ruleId: f.ruleId,
            severity: f.severity,
            message: f.message,
          });
        }
      } catch (e) {
        findings.push({
          file: doc.path,
          notation,
          ruleId: 'PARSE',
          severity: 'error',
          message: (e as Error).message,
        });
      }
      continue;
    }

    if (!isFileValidatableNotation(notation)) {
      // Report skipped notations as findings (FB-0006): a notation the validator
      // cannot read should fail loudly (or at least produce a finding), not silently pass.
      findings.push({
        file: doc.path,
        notation,
        ruleId: 'NOTATION-SKIP-001',
        severity: 'warning',
        message: `Notation "${notation}" is not yet validated by the CLI — check it in the Transitrix Studio preview.`,
      });
      skipped.push({ file: doc.path, notation });
      continue;
    }

    // Canon-projection form (07-action.md §4): view_config present, no inline
    // actions[] — resolve against canon/elements/** before validating, the
    // same way the VS Code preview does (action-preview.ts).
    if (notation === 'action' && isActionViewDoc(data)) {
      const model = ensureCanonModel();
      data = resolveAction(data, { elements: model.elements, relations: model.relations });
    }

    // Canon-projection form (02-dgca.md): view_config present, no inline
    // factors/goals/changes/actions — resolve against canon/elements/**
    // before validating, the same way the VS Code DGCA preview does
    // (dgca-preview.ts). Unlike the preview, repo-scope validate never ran
    // this resolution at all — every projection-form DGCA document failed
    // FGCA-004 unconditionally until now.
    if (notation === 'dgca' && isFGCAViewDoc(data)) {
      const model = ensureCanonModel();
      data = resolveFGCA(data, {
        elements: model.elements,
        relations: model.relations,
        progressData: ensureProgressData(),
      });
    }

    // Canon-projection form (04-goals.md §4): view_config present, no inline
    // goals[] — resolve against canon/elements/** before validating, the
    // same way the VS Code Goals preview does (goals-preview.ts).
    if (notation === 'goals' && isGoalsViewDoc(data)) {
      const model = ensureCanonModel();
      try {
        data = resolveGoals(data, { elements: model.elements, relations: model.relations });
      } catch (e) {
        findings.push({ file: doc.path, notation, ruleId: 'PARSE', severity: 'error', message: (e as Error).message });
        continue;
      }
    }

    const validateOpts = {
      catalog: ctx?.catalog,
      methodologyVersion: ctx?.methodologyVersion,
      compositionContract1: ctx?.compositionContract1,
      capabilityAttributes: notation === 'capability-map'
        ? resolveCapabilityAttributes(ensureRepoModel().elements.map(e => e.data),
          String((data as {capability_map?: {assessment_date?: unknown}})?.capability_map?.assessment_date ?? '')) : undefined,
      processParentEdges:
        notation === 'process-blueprint'
          ? collectInEffectProcessParentEdges(ensureRepoModel())
          : undefined,
    };

    if (notation === 'compliance-impact' && ctx) {
      for (const f of validateNotationDoc(notation, data, validateOpts).findings) {
        findings.push({
          file: doc.path,
          notation,
          ruleId: f.ruleId,
          severity: f.severity,
          message: f.message,
        });
      }
      const parsed = parseImpactViewConfig(data);
      if (parsed.ok) {
        for (const f of collectImpactViewResolutionFindings(parsed.config, ctx.catalog, ctx.complianceCanon)) {
          findings.push({
            file: doc.path,
            notation,
            ruleId: f.code,
            severity: f.severity,
            message: f.message,
          });
        }
        const matrix = buildImpactMatrix(ctx.complianceCanon, parsed.config);
        for (const f of matrix.findings) {
          findings.push({
            file: doc.path,
            notation,
            ruleId: f.code,
            severity: f.severity,
            message: f.message,
          });
        }
      }
      continue;
    }

    if (notation === 'coverage-metric' && ctx) {
      for (const f of validateNotationDoc(notation, data, validateOpts).findings) {
        findings.push({
          file: doc.path,
          notation,
          ruleId: f.ruleId,
          severity: f.severity,
          message: f.message,
        });
      }
      const parsed = parseCoverageMetricConfig(data);
      if (parsed.ok) {
        for (const f of collectCoverageViewResolutionFindings(parsed.config, ctx.catalog, ctx.complianceCanon)) {
          findings.push({
            file: doc.path,
            notation,
            ruleId: f.code,
            severity: f.severity,
            message: f.message,
          });
        }
        buildCoverageMatrix(ctx.complianceCanon, parsed.config);
      }
      continue;
    }

    for (const f of validateNotationDoc(notation, data, validateOpts).findings) {
      findings.push({
        file: doc.path,
        notation,
        ruleId: f.ruleId,
        severity: f.severity,
        message: f.message,
      });
    }
  }
  return { findings, skipped };
}

/** Collect YAML paths under `<root>/codex/**`. */
function loadCodexDocs(root: string): Array<{ path: string; text: string }> {
  const docs: Array<{ path: string; text: string }> = [];
  let entries: string[] = [];
  try {
    entries = modelPaths(root, 'codex').paths.map(p => path.relative('codex', p));
  } catch {
    return docs;
  }
  for (const rel of entries) {
    if (typeof rel !== 'string' || !isYaml(rel)) continue;
    const fullRel = path.join('codex', rel);
    let text: string;
    try {
      text = readFileSync(path.join(root, fullRel), 'utf-8');
    } catch {
      continue;
    }
    docs.push({ path: fullRel.replace(/\\/g, '/'), text });
  }
  return docs;
}

/** Validate every codex artefact under `codex/**` (#518 Phase C2). */
export function runCodexValidate(root: string): ViewFinding[] {
  const findings: ViewFinding[] = [];
  for (const doc of loadCodexDocs(root)) {
    let data: unknown;
    try {
      data = loadNotationYaml(doc.text);
    } catch (e) {
      findings.push({
        file: doc.path,
        notation: 'codex',
        ruleId: 'YAML',
        severity: 'error',
        message: (e as Error).message,
      });
      continue;
    }
    const key = resolveValidatorKey(data);
    if (key !== 'codex') continue;
    for (const f of validateNotationDoc('codex', data, { filePath: doc.path }).findings) {
      findings.push({
        file: doc.path,
        notation: 'codex',
        ruleId: f.ruleId,
        severity: f.severity,
        message: f.message,
      });
    }
  }
  return findings;
}

/** The subdirectory under `canon/` each `ComplianceSweepDir` maps to, and the
 *  set of notations swept from it — derived from the registry, never
 *  hardcoded, so a new notation opting into a sweep is a `src/validators/`
 *  file change only. */
function complianceSweepPlan(): Map<ComplianceSweepDir, Set<string>> {
  const plan = new Map<ComplianceSweepDir, Set<string>>();
  for (const reg of VALIDATOR_REGISTRATIONS) {
    if (!reg.complianceSweepDir) continue;
    let notations = plan.get(reg.complianceSweepDir);
    if (!notations) {
      notations = new Set();
      plan.set(reg.complianceSweepDir, notations);
    }
    notations.add(reg.notation);
  }
  return plan;
}

/** Validate every standalone element file under `canon/<dir>/**` whose
 *  `notation:` is in `notations`, with the repo catalogue (#518 Phase C3). */
function sweepComplianceDir(
  root: string,
  dir: string,
  notations: Set<string>,
  validateOpts: { catalog: RepoValidateContext['catalog'] },
  findings: ViewFinding[],
): void {
  let entries: string[] = [];
  try {
    entries = modelPaths(root, `canon/${dir}`).paths.map(p => path.relative(`canon/${dir}`, p));
  } catch {
    entries = [];
  }
  for (const rel of entries) {
    if (typeof rel !== 'string' || !isYaml(rel)) continue;
    const fullRel = path.join('canon', dir, rel).replace(/\\/g, '/');
    let data: unknown;
    try {
      data = loadNotationYaml(readFileSync(path.join(root, fullRel), 'utf-8'));
    } catch (e) {
      findings.push({
        file: fullRel,
        notation: '',
        ruleId: 'YAML',
        severity: 'error',
        message: (e as Error).message,
      });
      continue;
    }
    const notation = notationOf(data);
    if (!notation || !notations.has(notation)) continue;
    for (const f of validateNotationDoc(notation, data, validateOpts).findings) {
      findings.push({
        file: fullRel,
        notation,
        ruleId: f.ruleId,
        severity: f.severity,
        message: f.message,
      });
    }
  }
}

/** Sweep every notation registered with a `complianceSweepDir` — standalone
 *  element files under `canon/elements/**`, `canon/assertions/**`,
 *  `canon/verifications/**`, and `canon/validations/**` — with the repo
 *  catalogue (#518 Phase C3). Which notations get swept from which directory
 *  is discovered from the registry, not hardcoded here. */
export function runComplianceValidate(root: string, ctx: RepoValidateContext): ViewFinding[] {
  const findings: ViewFinding[] = [];
  const validateOpts = { catalog: ctx.catalog };
  for (const [dir, notations] of complianceSweepPlan()) {
    sweepComplianceDir(root, dir, notations, validateOpts, findings);
  }
  return findings;
}

/** Optional repo-scope gap-dashboard aggregates as warnings (#518 C3). */
export function runGapDashboardWarnings(ctx: RepoValidateContext): ViewFinding[] {
  const findings: ViewFinding[] = [];
  const index = buildComplianceIndex({
    requirements: ctx.complianceCanon.requirements,
    assertions: ctx.complianceCanon.assertions,
    verifications: ctx.complianceCanon.verifications,
    needs: ctx.complianceCanon.needs,
    validations: ctx.complianceCanon.validations,
  });
  const report = buildGapReport(index, { today: new Date().toISOString().slice(0, 10) });

  for (const req of report.requirementsWithoutAssertions) {
    findings.push({
      file: ctx.pathById.get(req.id) ?? req.id,
      notation: req.element_kind ?? 'requirement',
      ruleId: 'GAP-REQ-NO-ASSERT',
      severity: 'warning',
      message: `${req.element_kind === 'constraint' ? 'Constraint' : 'Requirement'} "${req.id}" has no assertion targeting it.`,
    });
  }
  for (const a of report.assertionsWithoutEvidence) {
    findings.push({
      file: ctx.pathById.get(a.id) ?? a.id,
      notation: 'assertion',
      ruleId: 'ASSERT-007',
      severity: 'warning',
      message: `Assertion "${a.id}" has status ${a.status} but no evidence.`,
    });
  }
  for (const a of report.staleAssertions) {
    findings.push({
      file: ctx.pathById.get(a.id) ?? a.id,
      notation: 'assertion',
      ruleId: 'ASSERT-008',
      severity: 'warning',
      message: `Assertion "${a.id}" next_review_at (${a.next_review_at}) is in the past.`,
    });
  }
  for (const req of report.requirementsWithoutVerification) {
    findings.push({
      file: ctx.pathById.get(req.id) ?? req.id,
      notation: req.element_kind ?? 'requirement',
      ruleId: 'REQ-VERIF-COVERAGE-001',
      severity: 'warning',
      message: `${req.element_kind === 'constraint' ? 'Constraint' : 'Requirement'} "${req.id}" has no verification targeting it.`,
    });
  }
  for (const req of report.requirementsWithUnresolvedVerification) {
    findings.push({
      file: ctx.pathById.get(req.id) ?? req.id,
      notation: req.element_kind ?? 'requirement',
      ruleId: 'REQ-VERIF-COVERAGE-002',
      severity: 'warning',
      message: `${req.element_kind === 'constraint' ? 'Constraint' : 'Requirement'} "${req.id}" has verification(s), but none has reached outcome pass or fail.`,
    });
  }
  for (const need of report.needsWithoutRequirements) {
    findings.push({
      file: ctx.pathById.get(need.id) ?? need.id,
      notation: 'need',
      ruleId: 'NEED-COVERAGE-001',
      severity: 'warning',
      message: `Need "${need.id}" has no requirement serving it.`,
    });
  }
  for (const need of report.needsWithoutValidation) {
    findings.push({
      file: ctx.pathById.get(need.id) ?? need.id,
      notation: 'need',
      ruleId: 'NEED-VALIDATION-COVERAGE-001',
      severity: 'warning',
      message: `Need "${need.id}" has no validation targeting it.`,
    });
  }
  for (const need of report.needsWithUnresolvedValidation) {
    findings.push({
      file: ctx.pathById.get(need.id) ?? need.id,
      notation: 'need',
      ruleId: 'NEED-VALIDATION-COVERAGE-002',
      severity: 'warning',
      message: `Need "${need.id}" has validation(s), but none has reached outcome pass or fail.`,
    });
  }

  return findings;
}

// ── Link suspicion (CONTRACT.md §16) ─────────────────────────────────────
//
// Git plumbing lives here (IO); the content-identity normalisation and the
// suspicion verdict itself are the pure `checkSuspicion` from
// `@transitrix/diagrams/link-suspicion.js`, ported from methodology's
// `scripts/check-link-suspicion.mjs`. Informational only — CONTRACT.md
// §16.2 "reports, never filters": every finding here is `severity:
// 'warning'` and never blocks a run.

/** One `git log --name-only` walk over the whole history, once per run,
 *  instead of a `git log -1 -- <path>` spawn per record/target — a
 *  meaningful cost difference on Windows, where process creation is
 *  expensive and a real repo can carry dozens of relations/assertions.
 *  `lastCommit` maps every path ever touched to the most recent commit that
 *  touched it (first-seen wins, since the walk is newest-first);
 *  `order` maps every commit hash to its recency rank (0 = HEAD, larger =
 *  older) so two commits can be compared without a further spawn. Swallows
 *  a missing/unreadable repo the same way the rest of this module swallows
 *  a missing directory. */
function buildPathHistoryIndex(root: string): { lastCommit: Map<string, string>; order: Map<string, number> } {
  const lastCommit = new Map<string, string>();
  const order = new Map<string, number>();
  let out: string;
  try {
    out = execFileSync('git', ['log', '--format=%x01%H', '--name-only'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1024 * 1024 * 64,
    });
  } catch {
    return { lastCommit, order };
  }
  let idx = 0;
  let currentHash: string | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('\x01')) {
      currentHash = line.slice(1).trim();
      if (currentHash && !order.has(currentHash)) order.set(currentHash, idx++);
      continue;
    }
    const p = line.trim();
    if (!p || !currentHash) continue;
    if (!lastCommit.has(p)) lastCommit.set(p, currentHash);
  }
  return { lastCommit, order };
}

/** The last commit whose diff added/removed a line matching `pattern`
 *  (git's pickaxe, `-G`) in `relPath` — used to anchor "agreement lapse" on
 *  the commit that actually set the agreement fields, not the file's last
 *  edit for any reason. Unlike the no-pattern case, this cannot be answered
 *  from {@link buildPathHistoryIndex}'s single walk (the pattern is
 *  per-target), so it stays a per-file spawn — bounded by the number of
 *  `agreement: agreed` elements, which is small in practice. */
function gitLastCommitMatching(root: string, relPath: string, pattern: string): string | undefined {
  try {
    const out = execFileSync(
      'git',
      ['log', '-1', '--format=%H', `-G${pattern}`, '--', relPath],
      { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

function gitShowAt(root: string, ref: string, relPath: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${ref}:${relPath}`], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

/** Every `migrations/<slug>/TRANSFORM.yaml` manifest under `root` (§16.3). */
function loadMigrationManifests(root: string): MigrationManifest[] {
  const manifests: MigrationManifest[] = [];
  let entries;
  try {
    entries = readdirSync(path.join(root, 'migrations'), { withFileTypes: true });
  } catch {
    return manifests;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let text: string;
    try {
      text = readFileSync(path.join(root, 'migrations', entry.name, 'TRANSFORM.yaml'), 'utf-8');
    } catch {
      continue;
    }
    manifests.push({ slug: entry.name, ...parseMigrationManifest(text) });
  }
  return manifests;
}

/** Fetch the target's content at the anchor commit and now, and run the pure
 *  §16.2 verdict. No anchor means nothing to compare — not suspicious
 *  (mirrors the reference script's `no-anchor` case).
 *
 *  Before paying for either `git show`: if the target's own last-touched
 *  commit (from {@link buildPathHistoryIndex}) is at or before the anchor —
 *  i.e. the target has not changed since the record last looked at it — the
 *  verdict is `not suspicious` without any further git IO. Only a target
 *  that changed *more recently* than the anchor needs the actual content
 *  comparison, since that change might have been envelope-only (exempt) or
 *  hatch-explained. An unresolvable ordering (either commit missing from
 *  the index — the log walk failed, or one of the paths predates the
 *  history it covers) falls back to the full content check rather than
 *  silently skipping it. */
function checkTargetSuspicion(
  root: string,
  anchor: string | undefined,
  targetRelPath: string,
  manifests: MigrationManifest[],
  historyIndex: { lastCommit: Map<string, string>; order: Map<string, number> },
): ReturnType<typeof checkSuspicion> {
  if (!anchor) return { suspicious: false };

  const targetLastCommit = historyIndex.lastCommit.get(targetRelPath);
  const anchorOrder = historyIndex.order.get(anchor);
  const targetOrder = targetLastCommit ? historyIndex.order.get(targetLastCommit) : undefined;
  if (anchorOrder !== undefined && targetOrder !== undefined && targetOrder >= anchorOrder) {
    // Target's last change is the anchor commit itself, or older — nothing
    // to have drifted since the record looked at it.
    return { suspicious: false };
  }

  const beforeText = gitShowAt(root, anchor, targetRelPath);
  let afterText: string | undefined;
  try {
    afterText = readFileSync(path.join(root, ...targetRelPath.split('/')), 'utf-8');
  } catch {
    afterText = undefined;
  }
  const applicable = manifests.filter((m) => m.appliesTo.includes(targetRelPath));
  return checkSuspicion(beforeText, afterText, applicable);
}

function buildIdIndex(model: RepoModelInput): Map<string, string> {
  const index = new Map<string, string>();
  for (const doc of model.elements) {
    const id = doc.data?.id;
    if (typeof id === 'string' && id) index.set(id, doc.path);
  }
  return index;
}

/** Endpoint-carrying zones and the field(s) on each record that name a link
 *  target — CONTRACT.md §16.2's "suspicion on a relation" application. */
const LINK_FOLDERS: Array<{ dir: string; endpointFields: string[] }> = [
  { dir: 'canon/relations', endpointFields: ['from', 'to'] },
  { dir: 'canon/assertions', endpointFields: ['about'] },
  { dir: 'canon/verifications', endpointFields: ['verifies'] },
  { dir: 'canon/validations', endpointFields: ['validates'] },
];

/** Link suspicion + agreement lapse (CONTRACT.md §16) over a loaded repo
 *  model: every REL/ASSERTION/VERIFICATION/VALIDATION endpoint, and every
 *  `agreement: agreed` element, checked against the content the record last
 *  looked at. Findings are informational (`severity: 'warning'`) — never
 *  block a run and never exclude anything from any other check. */
export function runLinkSuspicionCheck(root: string, model: RepoModelInput): ViewFinding[] {
  const findings: ViewFinding[] = [];
  const manifests = loadMigrationManifests(root);
  const index = buildIdIndex(model);
  const historyIndex = buildPathHistoryIndex(root);

  for (const { dir, endpointFields } of LINK_FOLDERS) {
    const docs = dir === 'canon/relations' ? model.relations : loadZoneDocs(root, dir);
    for (const doc of docs) {
      if (!doc.data) continue;
      const recordId = typeof doc.data.id === 'string' ? doc.data.id : '';
      const anchor = historyIndex.lastCommit.get(doc.path);
      for (const ef of endpointFields) {
        const targetId = doc.data[ef];
        if (typeof targetId !== 'string') continue;
        const targetPath = index.get(targetId);
        if (!targetPath) continue; // unresolved — a referential-integrity finding's concern, not this one
        const result = checkTargetSuspicion(root, anchor, targetPath, manifests, historyIndex);
        if (result.suspicious) {
          findings.push({
            file: doc.path,
            notation: notationOf(doc.data) || '',
            ruleId: 'LINK-SUSPECT-001',
            severity: 'warning',
            message:
              `Link${recordId ? ` "${recordId}"` : ''} to "${targetId}" (${targetPath}) may be stale — its ` +
              `content has changed since this record last looked at it` +
              `${result.hatchRefused ? ' (a declared migration did not fully explain the change — MECH-001)' : ''}.`,
          });
        }
      }
    }
  }

  // Agreement lapse — a REQUIREMENT/CONSTRAINT/NEED with agreement: agreed
  // whose statement changed since the agreement fields were last set.
  for (const doc of model.elements) {
    if (!doc.data || doc.data.agreement !== 'agreed') continue;
    const id = typeof doc.data.id === 'string' ? doc.data.id : '';
    const anchor = gitLastCommitMatching(root, doc.path, '^(agreement|agreed_by|agreed_at):');
    const result = checkTargetSuspicion(root, anchor, doc.path, manifests, historyIndex);
    if (result.suspicious) {
      findings.push({
        file: doc.path,
        notation: notationOf(doc.data) || '',
        ruleId: 'AGREEMENT-LAPSE-001',
        severity: 'warning',
        message:
          `"${id}" is agreement: agreed, but its statement has changed since the agreement was last set` +
          `${result.hatchRefused ? ' (a declared migration did not fully explain the change — MECH-001)' : ''}.`,
      });
    }
  }

  return findings;
}

/** Load the canon model under `root` and run the repo-scope checks: canon
 *  cross-references plus per-file notation sweep over canon/views/** and codex/**. */
export interface RunRepoValidateOptions {
  strict?: boolean;
}

export function runRepoValidate(root: string, options?: RunRepoValidateOptions): RepoScopeResult {
  const inventory = discoverModelFiles(root);
  const ctx = buildRepoValidateContext(root);
  const model = loadRepoModel(root);
  const canon = validateRepoModel(model);
  const { findings: viewNotations, skipped } = runViewValidate(root, ctx, model);
  const views = [...viewNotations, ...runDocumentSourceValidate(root)];

  const codex = runCodexValidate(root);
  const compliance = [
    ...runComplianceValidate(root, ctx),
    ...runGapDashboardWarnings(ctx),
  ];
  const linkSuspicion = runLinkSuspicionCheck(root, model);
  const result: RepoScopeResult = { canon, views, codex, compliance, linkSuspicion, skipped, observations: collectStrategyCoverageObservations(model) };
  result.coverage = completeRepoCoverage(root, result, ctx, inventory);
  if (options?.strict) {
    result.views = result.views.map(v => v.ruleId === 'NOTATION-SKIP-001' ? { ...v, severity: 'error' } : v);
  }
  return result;
}

/** Load the canon model under `root` and resolve it into the element/relation
 *  records a non-JS consumer can read — the output
 *  `validate --scope=repo --json --include-model` adds alongside findings.
 *  Reuses `loadRepoModel`, the same walk `runRepoValidate` uses for its canon
 *  cross-reference checks, so the two never see a different model. */
export function buildRepoModel(root: string): ResolvedRepoModel {
  return resolveRepoModel(loadRepoModel(root));
}

/** A canon finding blocks the run unless it explicitly opts into
 *  `severity: 'warning'` — every finding that predates that field (and every
 *  error-tier strategy-chain rule) has no `severity` set and stays blocking. */
function isCanonBlocking(f: RepoFinding): boolean {
  return f.severity !== 'warning';
}

/** True when the run has a blocking finding — a canon error or a view error.
 *  Canon/view/codex/compliance warnings and skipped files do not fail the run. */
export function repoScopeHasErrors(result: RepoScopeResult): boolean {
  return (
    result.canon.some(isCanonBlocking)
    || result.views.some((v) => v.severity === 'error')
    || result.codex.some((c) => c.severity === 'error')
    || result.compliance.some((c) => c.severity === 'error')
  );
}

/** Print the repo-scope result (human or JSON). Returns nothing; the caller sets
 *  the exit code via repoScopeHasErrors(). `model` is set only when the caller
 *  passed `--include-model` — omitted from the JSON entirely otherwise,
 *  so the default output shape is unchanged for existing consumers. */
export function reportRepoFindings(
  root: string,
  result: RepoScopeResult,
  useJson: boolean,
  model?: ResolvedRepoModel,
): void {
  const { canon, views, codex, compliance, linkSuspicion, skipped } = result;
  const canonErrors = canon.filter(isCanonBlocking);
  const canonWarnings = canon.filter((c) => c.severity === 'warning');
  const viewErrors = views.filter((v) => v.severity === 'error');
  const viewWarnings = views.filter((v) => v.severity === 'warning');
  const codexErrors = codex.filter((c) => c.severity === 'error');
  const codexWarnings = codex.filter((c) => c.severity === 'warning');
  const complianceErrors = compliance.filter((c) => c.severity === 'error');
  const complianceWarnings = compliance.filter((c) => c.severity === 'warning');
  const valid =
    canonErrors.length === 0
    && viewErrors.length === 0
    && codexErrors.length === 0
    && complianceErrors.length === 0;

  if (useJson) {
    console.log(
      JSON.stringify(
        {
          scope: 'repo',
          root,
          valid,
          findings: canon,
          observations: result.observations ?? [],
          views: { valid: viewErrors.length === 0, findings: views },
          codex: { valid: codexErrors.length === 0, findings: codex },
          compliance: { valid: complianceErrors.length === 0, findings: compliance },
          linkSuspicion,
          skipped,
          ...(result.coverage ? { coverage: result.coverage } : {}),
          ...(model ? { model } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (result.coverage) {
    const c = result.coverage;
    console.log(`Coverage: ${c.discovered} discovered, ${c.read} read, ${c.validated} validated, ${c.unvalidated} unvalidated, ${c.failed} failed.`);
    for (const entry of c.excluded) console.log(`  Excluded ${entry.path}: ${entry.reason}`);
  }

  if (result.observations?.length) {
    console.log('Coverage observations:');
    for (const observation of result.observations) console.log(`  ${observation.id}: ${observation.message}`);
  }

  if (valid && canon.length === 0 && views.length === 0 && codex.length === 0 && compliance.length === 0 && skipped.length === 0 && linkSuspicion.length === 0) {
    console.log(`✓ ${root} — repo-scope validation passed`);
    if (model) {
      console.log(`  Resolved model: ${model.elements.length} element(s), ${model.relations.length} relation(s)`);
    }
    console.log();
    return;
  }

  console.log();
  console.log(`${valid ? '✓' : '✗'} ${root}`);
  console.log();

  if (canon.length > 0) {
    console.log('Canon (elements / relations):');
    for (const f of canon) {
      const where = f.id ? f.id : '(file)';
      const mark = f.severity === 'warning' ? `\x1b[33m⚠ ${where}\x1b[0m` : `\x1b[31m✗ ${where}\x1b[0m`;
      console.log(`  ${mark} ${f.message}`);
    }
    console.log();
  }

  if (views.length > 0) {
    console.log('Views (canon/views):');
    let currentFile = '';
    for (const v of views) {
      if (v.file !== currentFile) {
        console.log(`  ${v.file} [${v.notation || 'yaml'}]`);
        currentFile = v.file;
      }
      const mark =
        v.severity === 'error' ? `\x1b[31m✗ ${v.ruleId}\x1b[0m` : `\x1b[33m⚠ ${v.ruleId}\x1b[0m`;
      console.log(`    ${mark} ${v.message}`);
    }
    console.log();
  }

  if (codex.length > 0) {
    console.log('Codex (codex/):');
    let currentFile = '';
    for (const c of codex) {
      if (c.file !== currentFile) {
        console.log(`  ${c.file} [codex]`);
        currentFile = c.file;
      }
      const mark =
        c.severity === 'error' ? `\x1b[31m✗ ${c.ruleId}\x1b[0m` : `\x1b[33m⚠ ${c.ruleId}\x1b[0m`;
      console.log(`    ${mark} ${c.message}`);
    }
    console.log();
  }

  if (compliance.length > 0) {
    console.log('Compliance (requirements / assertions):');
    let currentFile = '';
    for (const c of compliance) {
      if (c.file !== currentFile) {
        console.log(`  ${c.file} [${c.notation || 'yaml'}]`);
        currentFile = c.file;
      }
      const mark =
        c.severity === 'error' ? `\x1b[31m✗ ${c.ruleId}\x1b[0m` : `\x1b[33m⚠ ${c.ruleId}\x1b[0m`;
      console.log(`    ${mark} ${c.message}`);
    }
    console.log();
  }

  if (linkSuspicion.length > 0) {
    console.log('Link suspicion (CONTRACT.md §16 — informational, never blocking):');
    let currentFile = '';
    for (const s of linkSuspicion) {
      if (s.file !== currentFile) {
        console.log(`  ${s.file} [${s.notation || 'yaml'}]`);
        currentFile = s.file;
      }
      console.log(`    \x1b[33m⚠ ${s.ruleId}\x1b[0m ${s.message}`);
    }
    console.log();
  }

  if (skipped.length > 0) {
    console.log(
      `Skipped — notation not yet validated by the CLI (check in the preview): ${skipped.length} file${skipped.length === 1 ? '' : 's'}`,
    );
    for (const s of skipped) {
      console.log(`  • ${s.file} [${s.notation}]`);
    }
    console.log();
  }

  const parts: string[] = [];
  const infoCount = [...views, ...codex, ...compliance].filter(f => f.severity === 'info').length;
  if (infoCount > 0) parts.push(`${infoCount} informational finding${infoCount === 1 ? '' : 's'}`);
  if (canonErrors.length > 0) {
    parts.push(`\x1b[31m${canonErrors.length}\x1b[0m canon error${canonErrors.length === 1 ? '' : 's'}`);
  }
  if (canonWarnings.length > 0) {
    parts.push(
      `\x1b[33m${canonWarnings.length}\x1b[0m canon warning${canonWarnings.length === 1 ? '' : 's'}`,
    );
  }
  if (viewErrors.length > 0) {
    parts.push(`\x1b[31m${viewErrors.length}\x1b[0m view error${viewErrors.length === 1 ? '' : 's'}`);
  }
  if (viewWarnings.length > 0) {
    parts.push(
      `\x1b[33m${viewWarnings.length}\x1b[0m view warning${viewWarnings.length === 1 ? '' : 's'}`,
    );
  }
  if (codexErrors.length > 0) {
    parts.push(`\x1b[31m${codexErrors.length}\x1b[0m codex error${codexErrors.length === 1 ? '' : 's'}`);
  }
  if (codexWarnings.length > 0) {
    parts.push(
      `\x1b[33m${codexWarnings.length}\x1b[0m codex warning${codexWarnings.length === 1 ? '' : 's'}`,
    );
  }
  if (complianceErrors.length > 0) {
    parts.push(
      `\x1b[31m${complianceErrors.length}\x1b[0m compliance error${complianceErrors.length === 1 ? '' : 's'}`,
    );
  }
  if (complianceWarnings.length > 0) {
    parts.push(
      `\x1b[33m${complianceWarnings.length}\x1b[0m compliance warning${complianceWarnings.length === 1 ? '' : 's'}`,
    );
  }
  if (linkSuspicion.length > 0) {
    parts.push(
      `\x1b[33m${linkSuspicion.length}\x1b[0m link-suspicion finding${linkSuspicion.length === 1 ? '' : 's'}`,
    );
  }
  if (parts.length > 0) {
    console.log(`Repo-scope validation: ${parts.join(', ')}`);
    console.log();
  }

  if (model) {
    console.log(`Resolved model: ${model.elements.length} element(s), ${model.relations.length} relation(s)`);
    console.log();
  }
}
