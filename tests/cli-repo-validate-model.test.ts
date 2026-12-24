import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { describe, it, expect } from 'vitest'

// Spawns the built CLI (dist/cli.js — produced by the `pretest` build step),
// same pattern as cli.test.ts.
// For retained-base evidence, build that checkout first, then run this suite
// with STUDIO_CLI_PATH=/absolute/base/dist/cli.js STUDIO_RETAINED_BASE=1
// STUDIO_CLI_EVIDENCE=1 npm run test:core -- tests/cli-repo-validate-model.test.ts.
// For candidate evidence: npm run build && npm run compile &&
// STUDIO_CLI_EVIDENCE=1 npm run test:core -- tests/cli-repo-validate-model.test.ts.
// Capture the checkout's git head and CLI version alongside each runner log.
const cliPath = process.env.STUDIO_CLI_PATH ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js')
const retainedBase = process.env.STUDIO_RETAINED_BASE === '1'
const acmeCorpRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'organizations', 'acme_corp')

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
  if (process.env.STUDIO_CLI_EVIDENCE === '1') {
    console.log(JSON.stringify({ command: [process.execPath, cliPath, ...args],
      status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error?.message }))
  }
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

// `validate --scope=repo --json --include-model` emits the resolved
// canon/elements/** and canon/relations/** records, for a non-JS consumer
// (DSM's Go importer) that wants the parsed model without re-implementing
// the notation schema.
describe('CLI validate --scope=repo --include-model', () => {
  it('omits the `model` key by default (existing --json consumers unaffected)', () => {
    const { stdout } = runCli(['validate', '--scope=repo', '--root', acmeCorpRoot, '--json'])
    const output = JSON.parse(stdout)
    expect('model' in output).toBe(false)
  })

  it('emits resolved element and relation records with --include-model', () => {
    const { status, stdout } = runCli(['validate', '--scope=repo', '--root', acmeCorpRoot, '--json', '--include-model'])
    // The fixture has real findings and a model larger than a pipe buffer.
    // A nonzero exit must still deliver the complete JSON to consumers.
    expect(status).toBe(1)
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(65_536)
    const output = JSON.parse(stdout)
    expect(Array.isArray(output.model.elements)).toBe(true)
    expect(Array.isArray(output.model.relations)).toBe(true)
    expect(output.model.elements.length).toBeGreaterThan(0)
    expect(output.model.relations.length).toBeGreaterThan(0)

    const driver = output.model.elements.find((e: { id: string }) => e.id === 'DRIVER-COMP-1')
    expect(driver).toMatchObject({
      id: 'DRIVER-COMP-1',
      name: 'Support response time',
      notation: 'driver',
      type: 'internal',
      layer: 'motivation',
    })
    expect(driver.sourceFile).toMatch(/canon\/elements\/01_motivation\/factors\/DRIVER-COMP-1\.yaml$/)

    // `data` carries the full parsed element — canon-authored fields beyond
    // the minimal identity set (e.g. `description`) are readable without an
    // engine schema change.
    expect(driver.data).toMatchObject({
      notation: 'driver',
      id: 'DRIVER-COMP-1',
      name: 'Support response time',
      type: 'internal',
    })
    expect(typeof driver.data.description).toBe('string')
    expect(driver.data.description.length).toBeGreaterThan(0)

    const relation = output.model.relations.find((r: { id: string }) => r.id === 'REL-EMP-PERSON-OPS-1')
    expect(relation).toMatchObject({
      id: 'REL-EMP-PERSON-OPS-1',
      kind: 'employment',
      source: 'ACTOR-PERSON-1',
      target: 'ACTOR-OPS-1',
    })
  })

  it('every relation record resolves to non-empty source/target ids', () => {
    const { stdout } = runCli(['validate', '--scope=repo', '--root', acmeCorpRoot, '--json', '--include-model'])
    const output = JSON.parse(stdout)
    for (const r of output.model.relations) {
      expect(typeof r.source).toBe('string')
      expect(r.source.length).toBeGreaterThan(0)
      expect(typeof r.target).toBe('string')
      expect(r.target.length).toBeGreaterThan(0)
    }
  })

  it('--include-model without --json does not error (flag is a no-op outside JSON mode)', () => {
    const { status } = runCli(['validate', '--scope=repo', '--root', acmeCorpRoot, '--include-model'])
    // acme_corp has pre-existing compliance findings unrelated to this flag —
    // only assert the process ran and did not crash on the new flag.
    expect([0, 1]).toContain(status)
  })
})

// Reproduce via the built Studio entry point after `npm run build`.
// Retained source: Studio 3.11.0, 14b700d691d550535e8b470969a0d49db74f206a.
// On that base the mixed-kind case incorrectly counts 4 validated, 0 unvalidated.
const admission = {
  zone: 'canon', admitted_at: '2026-01-01', admitted_by: 'synthetic-example',
  gate_checks: { uniqueness: 'pass', consistency: 'pass', completeness: 'pass' },
  valid_from: '2026-01-01', valid_to: null,
}
function withCatalogue(version: string, docs: Record<string, object>, check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'relation-cli-'))
  try {
    writeFileSync(join(root, 'transitrix.yaml'), `methodology_version: ${version}\n`)
    for (const [file, data] of Object.entries(docs)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), JSON.stringify(data))
    }
    check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const processDocs = () => Object.fromEntries(['A', 'B'].map(label => [
  `canon/elements/PROCESS-${label}-1.yaml`,
  { ...admission, notation: 'process', id: `PROCESS-${label}-1`, name: label },
]))
const relDoc = (type: string, id = 'REL-SYN-1') => ({
  ...admission, notation: 'relation', id, type, from: 'PROCESS-A-1', to: 'PROCESS-B-1',
})

describe('CLI relation coverage', () => {
  it('names unknown kinds without replacing skip policy with file-scope errors', () => {
    const file = 'canon/relations/REL-UNKNOWN-1.yaml'
    withCatalogue('9.0.0', { ...processDocs(),
      'canon/relations/REL-SYN-1.yaml': relDoc('process_parent'),
      [file]: relDoc('unknown_kind', 'REL-UNKNOWN-1'),
    }, root => {
      for (const strict of [false, true]) {
        const args = ['validate', '--scope=repo', '--root', root, ...(strict ? ['--strict'] : [])]
        const json = runCli([...args, '--json'])
        expect(json.status).toBe(strict && !retainedBase ? 1 : 0)
        const output = JSON.parse(json.stdout)
        if (retainedBase) {
          expect(output.coverage).toMatchObject({ discovered: 4, read: 4, validated: 4, unvalidated: 0, failed: 0 })
          expect(output.views.findings).toEqual([])
          const human = runCli(args)
          expect(human.status).toBe(0)
          expect(human.stdout).toContain('4 discovered, 4 read, 4 validated, 0 unvalidated, 0 failed')
          continue
        }
        expect(output.coverage).toMatchObject({ discovered: 4, read: 4, validated: 3, unvalidated: 1, failed: 0 })
        expect(output.coverage.files.find((f: { file: string }) => f.file === file)).toMatchObject({ status: 'unvalidated', read: true })
        expect(output.views.findings).toEqual([expect.objectContaining({ file, ruleId: 'NOTATION-SKIP-001', severity: strict ? 'error' : 'warning', message: expect.stringContaining('unknown_kind') })])
        expect(output.findings).toEqual([])
        const human = runCli(args)
        expect(human.status).toBe(json.status)
        expect(human.stdout).toContain('4 discovered, 4 read, 3 validated, 1 unvalidated, 0 failed')
        for (const text of [file, 'unknown_kind', 'NOTATION-SKIP-001']) expect(human.stdout).toContain(text)
      }
      const single = runCli(['validate', join(root, file), '--json'])
      expect(single.status).toBe(1)
      expect(single.stdout).toContain('REL-001')
    })
  })

  it.each([false, true])('retains supported-kind coverage with dangling endpoint = %s', dangling => {
    withCatalogue('9.0.0', { ...processDocs(), 'canon/relations/REL-SYN-1.yaml': {
      ...relDoc('process_parent'), to: dangling ? 'PROCESS-MISSING-1' : 'PROCESS-B-1',
    } }, root => {
      const result = runCli(['validate', '--scope=repo', '--root', root, '--json'])
      const output = JSON.parse(result.stdout)
      expect(result.status).toBe(dangling ? 1 : 0)
      expect(output.coverage).toMatchObject({ discovered: 3, read: 3, validated: 3, unvalidated: 0, failed: 0 })
      expect(output.views.findings).toEqual([])
      // Legacy canon findings omit severity; omission is the blocking error tier.
      if (dangling) expect(output.findings.map((f: { severity?: string }) => ({
        ...f, severity: f.severity ?? 'error',
      }))).toContainEqual(expect.objectContaining({ ruleId: 'REL-002', severity: 'error' }))
      else expect(output.findings).toEqual([])
    })
  })

  it.each([false, true])('preserves selected temporal composition, outside lifetime = %s', outside => {
    withCatalogue('application-composition-contract-1', {
      'canon/elements/APPLICATION-SYN-1.yaml': { ...admission, notation: 'application', id: 'APPLICATION-SYN-1', name: 'App' },
      'canon/elements/APPLICATION_COMPONENT-SYN-1.yaml': { ...admission, notation: 'application-component', id: 'APPLICATION_COMPONENT-SYN-1', name: 'Component' },
      'canon/relations/REL-SYN-1.yaml': { ...relDoc('composition'), from: 'APPLICATION-SYN-1', to: 'APPLICATION_COMPONENT-SYN-1', valid_from: outside ? '2025-01-01' : '2026-01-01' },
    }, root => {
      const result = runCli(['validate', '--scope=repo', '--root', root, '--json'])
      const output = JSON.parse(result.stdout)
      expect(result.status).toBe(outside ? 1 : 0)
      expect(output.coverage).toMatchObject({ discovered: 3, read: 3, validated: 2, unvalidated: 1, failed: 0 })
      expect(output.views.findings).toEqual([expect.objectContaining({ notation: 'application', ruleId: 'NOTATION-SKIP-001', severity: 'warning' })])
      if (outside) expect(output.findings.map((f: { severity?: string }) => ({
        ...f, severity: f.severity ?? 'error',
      }))).toContainEqual(expect.objectContaining({ ruleId: 'REL-003', severity: 'error', message: expect.stringContaining('outside endpoint lifetime') }))
      else expect(output.findings).toEqual([])
    })
  })
})
