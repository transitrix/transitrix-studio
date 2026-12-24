// Standalone-element envelope checks — the error-severity subset of DSM's Go
// `Validate*Element` functions (`api02/internal/importer/{goal_element,
// action_element}.go` in transitrix-dsm), ported onto the standalone-element
// repo shape (`canon/elements/**`) that `validate --scope=repo` already
// loads. Sibling to `check-strategy-chain.ts` (which covers cross-element
// reference/cycle rules); this file covers the per-element envelope rules —
// id presence/grammar, name presence, and the ACTION type vocabulary +
// deprecated-alias warnings.
//
// DSM identifies "this file is a GOAL/ACTION element" by its folder location
// during the import walk (`canon/elements/01_motivation/goals/`,
// `canon/elements/05_implementation/actions/`) — the validator functions
// receive an already-typed struct, so a wrong `notation` value on that
// struct is still checkable (`GOAL-ELEM-001`/the notation branch of
// `ACTION-001`). This repo-scope model has no such pre-typing
// (`RepoModelInput.elements` is a flat, untyped list from `canon/elements/**`)
// — candidate selection here is content-based (the element's own `notation`
// field), same convention as `check-strategy-chain.ts`'s `collectByNotation`.
// That means a candidate is by construction already notation-correct, so
// GOAL-ELEM-001's and ACTION-001's "wrong notation" case can never fire here
// — tried an id-prefix-based candidate signal instead (matching on a `GOAL-`/
// `ACTION-` id TYPE prefix regardless of notation) to cover that case, but it
// produced false positives against this repo's own test fixtures, which
// reuse a `GOAL-`-prefixed id under a `goals/` path for an unrelated
// notation as a referential-integrity test double
// (`validate-repo.test.ts`'s `GOAL-OPS-1`/notation:'assessment' fixture) —
// there is no reliable, adopter-folder-layout-independent way to tell
// "misfiled element" from "id reused for something else" without DSM's own
// folder-based typing. Flagged for a decision, same as `GOALS-008`: skip
// permanently, or scope a follow-up once the repo-scope model gains
// path-aware typing.
//
// Rule codes are DSM's own — not invented here — so DSM can map a CLI
// finding straight back onto its import-log taxonomy (`RepoFinding.ruleId`).
//
// Ported (error-severity, blocking):
//   GOAL-ELEM-002   — GOAL element `id` is missing.
//   GOAL-ELEM-003   — GOAL element `name` is missing.
//   ACTION-001      — ACTION element `id` or `name` is missing.
//   ACTION-002      — ACTION element `type` is set but not one of
//                      Initiative | Strategic Initiative | Programme |
//                      Project | Task (Strategic Initiative is an accepted
//                      alias for Initiative). DSM treats this as fatal — the
//                      type vocabulary has real behavioural teeth downstream.
//
// Ported (warning-severity, advisory):
//   GOAL-ELEM-002   — GOAL element `id` does not match the canonical
//                      `GOAL-[<middle>-]<INTEGER>` grammar (non-fatal —
//                      DSM still imports it).
//   ACTION-001      — ACTION element `id` does not match the canonical
//                      `ACTION-[<middle>-]<INTEGER>` grammar.
//   ACTION-005      — ACTION element uses a deprecated alias: `notation:
//                      activity` (pre-2026-06-25), an `ACTIVITY-` id prefix,
//                      or the `activity_type` field (rename to `type`).
//
// Not ported: GOALS-007 (duplicate id) / ACT-004 (duplicate id) — already
// covered generically by `validate-repo.ts`'s `checkIdUniqueness`, which
// spans every canon element/relation id, not just GOAL/ACTION. Porting a
// second, notation-scoped duplicate check here would just double-report the
// same defect under two rule codes.

import { docId } from './validate-repo.js';
import type { RepoDoc, RepoFinding, RepoModelInput } from './types.js';
import { isoDate } from '../standalone/validate.js';

const PScope: RepoFinding['scope'] = 'repo';

const GOAL_ELEM_ID_RE = /^GOAL-([A-Z0-9]+-)*[0-9]+$/;
const ACTION_ELEM_ID_RE = /^ACTION-([A-Z0-9]+-)*[0-9]+$/;

/** ACTION scale-level vocabulary (elements/24-action.md §1). "Strategic
 *  Initiative" is an accepted alias for "Initiative", matching DSM's
 *  `actionTypeVocabulary` (action_element.go). */
const ACTION_TYPE_VOCABULARY = new Set([
  'Initiative',
  'Strategic Initiative',
  'Programme',
  'Project',
  'Task',
]);

function readString(data: Record<string, unknown>, key: string): string | undefined {
  const v = data[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

interface ElementCandidate {
  id: string | undefined;
  doc: RepoDoc;
  data: Record<string, unknown>;
}

function collectCandidates(
  elements: RepoDoc[],
  matches: (data: Record<string, unknown>) => boolean,
): ElementCandidate[] {
  const out: ElementCandidate[] = [];
  for (const doc of elements) {
    if (!doc.data) continue;
    if (!matches(doc.data)) continue;
    out.push({ id: docId(doc) ?? undefined, doc, data: doc.data });
  }
  return out;
}

/** GOAL-ELEM-002/003 — the GOAL element envelope: id presence + grammar,
 *  name presence. Candidate selection is content-based (`notation === 'goal'`)
 *  — see the module header for why `GOAL-ELEM-001` (wrong notation) isn't
 *  ported here. */
function checkGoalElements(elements: RepoDoc[], findings: RepoFinding[]): void {
  const candidates = collectCandidates(elements, (data) => data['notation'] === 'goal');

  for (const { id, data } of candidates) {
    const where = id ?? '';

    if (!id) {
      findings.push({
        scope: PScope,
        id: '',
        ruleId: 'GOAL-ELEM-002',
        message: 'GOAL-ELEM-002: GOAL element id is missing.',
      });
    } else if (!GOAL_ELEM_ID_RE.test(id)) {
      findings.push({
        scope: PScope,
        id,
        ruleId: 'GOAL-ELEM-002',
        severity: 'warning',
        message: `GOAL-ELEM-002: goal id '${id}' does not match GOAL-[<middle>-]<INTEGER>.`,
      });
    }

    if (!readString(data, 'name')) {
      findings.push({
        scope: PScope,
        id: where,
        ruleId: 'GOAL-ELEM-003',
        message: `GOAL-ELEM-003: GOAL element '${where || '(no id)'}' name is missing.`,
      });
    }
  }
}

/** ACTION-001/002/005 — the ACTION element envelope: id presence + grammar,
 *  name presence, type vocabulary, and the pre-2026-06-25 deprecated aliases
 *  (`notation: activity`, `ACTIVITY-` id prefix, `activity_type` field).
 *  Candidate selection is content-based (`notation === 'action'` or the
 *  deprecated `'activity'` alias) — see the module header for why
 *  `ACTION-001`'s "wrong notation" case isn't ported here. */
function checkActionElements(elements: RepoDoc[], findings: RepoFinding[]): void {
  const candidates = collectCandidates(
    elements,
    (data) => data['notation'] === 'action' || data['notation'] === 'activity',
  );

  for (const { id, data } of candidates) {
    const where = id ?? '';

    if (data['notation'] === 'activity') {
      findings.push({
        scope: PScope,
        id: where,
        ruleId: 'ACTION-005',
        severity: 'warning',
        message: `ACTION-005: element '${where || '(no id)'}' notation 'activity' is deprecated; migrate to 'action'.`,
      });
    }

    if (!id) {
      findings.push({
        scope: PScope,
        id: '',
        ruleId: 'ACTION-001',
        message: 'ACTION-001: ACTION element id is missing.',
      });
    } else if (id.startsWith('ACTIVITY-')) {
      findings.push({
        scope: PScope,
        id,
        ruleId: 'ACTION-005',
        severity: 'warning',
        message: `ACTION-005: id '${id}' uses the deprecated ACTIVITY- prefix; migrate to ACTION-.`,
      });
    } else if (!ACTION_ELEM_ID_RE.test(id)) {
      findings.push({
        scope: PScope,
        id,
        ruleId: 'ACTION-001',
        severity: 'warning',
        message: `ACTION-001: action id '${id}' does not match ACTION-[<middle>-]<INTEGER>.`,
      });
    }

    if (!readString(data, 'name')) {
      findings.push({
        scope: PScope,
        id: where,
        ruleId: 'ACTION-001',
        message: `ACTION-001: ACTION element '${where || '(no id)'}' name is missing.`,
      });
    }

    let actionType = readString(data, 'type');
    if (!actionType) {
      const legacy = readString(data, 'activity_type');
      if (legacy) {
        findings.push({
          scope: PScope,
          id: where,
          ruleId: 'ACTION-005',
          severity: 'warning',
          message: `ACTION-005: element '${where || '(no id)'}' field 'activity_type' is deprecated; migrate to 'type'.`,
        });
        actionType = legacy;
      }
    }
    if (actionType && !ACTION_TYPE_VOCABULARY.has(actionType)) {
      findings.push({
        scope: PScope,
        id: where,
        ruleId: 'ACTION-002',
        message: `ACTION-002: element '${where || '(no id)'}' type '${actionType}' is not one of Initiative, Programme, Project, Task.`,
      });
    }
  }
}

/**
 * Run the standalone-element envelope checks (GOAL-ELEM-001..003,
 * ACTION-001/002/005) over the loaded element set and append findings.
 * Called from `validateRepoModel` alongside `checkStrategyChainSemantics`.
 * Pure, deterministic order.
 */
export function checkElementHygiene(input: RepoModelInput, findings: RepoFinding[]): void {
  checkGoalElements(input.elements, findings);
  checkActionElements(input.elements, findings);
  if (input.compositionContract1 || input.methodologyVersion === 'application-composition-contract-1') checkComposition(input, findings);
}

function checkComposition(input: RepoModelInput, findings: RepoFinding[]): void {
  const day = (v: string) => Date.parse(v) / 86400000;
  const window = (d: Record<string, unknown>) => (d.valid_from === null || isoDate(d.valid_from)) && (d.valid_to === null || isoDate(d.valid_to))
    ? { start: day(d.valid_from === null ? '0001-01-01' : d.valid_from), end: d.valid_to === null ? Infinity : day(d.valid_to) } : undefined;
  const admitted = (d: Record<string, unknown>) => d.zone === 'canon'
    && (d.admission_state === undefined || d.admission_state === 'active')
    && isoDate(d.admitted_at)
    && typeof d.admitted_by === 'string' && d.admitted_by.trim().length > 0
    && !!d.gate_checks && typeof d.gate_checks === 'object' && !Array.isArray(d.gate_checks)
    && ['uniqueness', 'consistency', 'completeness'].every(k =>
      (d.gate_checks as Record<string, unknown>)[k] === 'pass')
    && Object.values(d.gate_checks).every(v => v === 'pass');
  // Never select a conflicting identity/lifetime by document order.
  const counts = new Map<string, number>();
  for (const doc of input.elements) {
    const id = docId(doc);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const ambiguous = new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
  const nodes = new Map(input.elements.filter(d => {
    const id = docId(d);
    return id && !ambiguous.has(id) && d.data && admitted(d.data);
  }).map(d => [docId(d), d]));
  // Resolve migration bridges before comparing ownership identities. Ambiguous
  // aliases never select an arbitrary endpoint; live IDs retain precedence.
  const aliases = new Map<string, string | null>();
  for (const [id, doc] of nodes) {
    if (!id || !Array.isArray(doc.data?.former_ids)) continue;
    for (const alias of doc.data.former_ids) {
      if (typeof alias !== 'string' || counts.has(alias)) continue;
      aliases.set(alias, aliases.has(alias) ? null : id);
    }
  }
  const canonical = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    if (ambiguous.has(value)) return '';
    return nodes.has(value) ? value : aliases.get(value) ?? '';
  };
  const edges: Array<{ from: string; to: string; id: string; start: number; end: number }> = [];
  const report = (code: string, file: string, ids: string[], rels: string[], at: number, expected: string, actual: string) => findings.push({
    scope: 'repo', id: ids[0] ?? '', ruleId: code,
    message: `${file}: ${code === 'REL-002' ? 'composition.from/to' : code === 'REL-003' ? 'composition.valid_from/valid_to' : 'composition.parent_coverage'}: expected ${expected}; actual ${actual}; affected IDs ${JSON.stringify(ids)}; REL IDs ${JSON.stringify(rels)}; witness ${new Date(at * 86400000).toISOString().slice(0, 10)}.`,
  });
  for (const doc of input.relations) {
    const d = doc.data;
    if (!d || d.type !== 'composition' || !admitted(d)) continue;
    const from = canonical(d.from), to = canonical(d.to);
    const a = nodes.get(from)?.data, b = nodes.get(to)?.data, w = window(d), id = docId(doc) ?? doc.path;
    const typed = (identity: string, data: Record<string, unknown> | undefined) =>
      data?.notation === (identity.startsWith('APPLICATION_COMPONENT-') ? 'application-component' : 'application');
    if (!a || !b || !['APPLICATION', 'APPLICATION_COMPONENT'].includes(from.split('-')[0])
      || to.split('-')[0] !== 'APPLICATION_COMPONENT'
      || !typed(from, a) || !typed(to, b)) {
      report('REL-002', doc.path, [from || String(d.from), to || String(d.to)], [id], w?.start ?? 0, 'admitted typed endpoints', 'unresolved or wrong TYPE');
      continue;
    }
    const aw = window(a), bw = window(b);
    if (!w || !aw || !bw || w.start > w.end || aw.start > aw.end || bw.start > bw.end) {
      findings.push({ scope: 'repo', id, ruleId: 'SCHEMA_INVALID',
        message: `${doc.path}: composition.valid_from/valid_to: expected valid ordered relation and endpoint lifetimes; actual ${JSON.stringify({
          relation: [d.valid_from, d.valid_to], from: [a.valid_from, a.valid_to], to: [b.valid_from, b.valid_to],
        })}; affected IDs ${JSON.stringify([from, to])}; REL IDs ${JSON.stringify([id])}; witness invalid lifetime.` });
      continue;
    }
    if (w.start < aw.start || w.start < bw.start || w.end > aw.end || w.end > bw.end) {
      report('REL-003', doc.path, [from, to], [id], w.start, 'entire window contained in endpoint lifetimes', 'outside endpoint lifetime');
      continue;
    }
    edges.push({ ...w, from, to, id });
  }
  // Index once: scanning every edge for every component makes a deep,
  // otherwise valid catalogue quadratic before cycle traversal even starts.
  // Keep all edges (including duplicates) so ownership evidence is unchanged.
  const incomingById = new Map<string, typeof edges>();
  for (const edge of edges) {
    const incoming = incomingById.get(edge.to) ?? [];
    incoming.push(edge);
    incomingById.set(edge.to, incoming);
  }
  for (const [id, doc] of nodes) {
    if (!id || id.split('-')[0] !== 'APPLICATION_COMPONENT' || !doc.data) continue;
    const w = window(doc.data);
    if (!w || w.start > w.end) {
      findings.push({ scope: 'repo', id, ruleId: 'SCHEMA_INVALID',
        message: `${doc.path}: composition.valid_from/valid_to: expected valid ordered component lifetime; actual ${JSON.stringify([
          doc.data.valid_from, doc.data.valid_to,
        ])}; affected IDs ${JSON.stringify([id])}; REL IDs ${JSON.stringify((incomingById.get(id) ?? []).map(e => e.id))}; witness invalid lifetime.` });
      continue;
    }
    const incoming = incomingById.get(id) ?? [];
    const points = new Set([w.start, ...incoming.map(e => e.start), ...incoming.filter(e => Number.isFinite(e.end)).map(e => e.end + 1)]);
    for (const at of [...points].sort((a, b) => a - b)) {
      if (at < w.start || at > w.end) continue;
      const parents = incoming.filter(e => e.start <= at && at <= e.end);
      if (parents.length !== 1) {
        const evidence = parents.length ? parents : incoming;
        const next = [...points].filter(p => p > at).sort((a, b) => a - b)[0];
        const end = Math.min(w.end, next === undefined ? Infinity : next - 1);
        const endText = Number.isFinite(end) ? new Date(end * 86400000).toISOString().slice(0, 10) : 'unbounded';
        const interval = `[${new Date(at * 86400000).toISOString().slice(0, 10)}, ${endText}]`;
        report('SCHEMA_INVALID', doc.path, [id, ...evidence.map(e => e.from)], evidence.map(e => e.id), at, 'exactly one parent throughout lifetime', `${parents.length} parents throughout ${interval}`);
      }
    }
  }
  // The active graph changes only at interval boundaries. Checking each start
  // therefore detects common-date cycles without rejecting historical reversal.
  // Iterative DFS keeps deeply nested valid catalogues off the JS call stack.
  for (const at of [...new Set(edges.map(e => e.start))].sort((a, b) => a - b)) {
    const adjacency = new Map<string, typeof edges>();
    for (const edge of edges) {
      if (edge.start > at || edge.end < at) continue;
      const outgoing = adjacency.get(edge.from) ?? [];
      outgoing.push(edge);
      adjacency.set(edge.from, outgoing);
    }
    const finished = new Set<string>();
    for (const root of adjacency.keys()) {
      if (finished.has(root)) continue;
      const path = [root], rels: string[] = [];
      const positions = new Map([[root, 0]]);
      const stack = [{ node: root, next: 0 }];
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const edge = adjacency.get(frame.node)?.[frame.next++];
        if (!edge) {
          finished.add(frame.node);
          positions.delete(frame.node);
          stack.pop();
          path.pop();
          if (rels.length) rels.pop();
        } else if (positions.has(edge.to)) {
          const start = positions.get(edge.to)!;
          const ids = path.slice(start), evidence = [...rels.slice(start), edge.id];
          findings.push({ scope: 'repo', id: edge.id, ruleId: 'SCHEMA_INVALID',
            message: `${input.relations.find(d => docId(d) === edge.id)?.path ?? edge.id}: composition.from/to: expected acyclic ownership; actual cycle; affected IDs ${JSON.stringify(ids)}; REL IDs ${JSON.stringify(evidence)}; witness ${new Date(at * 86400000).toISOString().slice(0, 10)}.` });
        } else if (!finished.has(edge.to)) {
          positions.set(edge.to, path.length);
          path.push(edge.to);
          rels.push(edge.id);
          stack.push({ node: edge.to, next: 0 });
        }
      }
    }
  }
}
