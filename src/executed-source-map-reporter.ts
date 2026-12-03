/**
 * Executed-source-map reporter — gate-latency-selection-and-retry-policy-2026-09-06, P-002.
 *
 * Records, per test FILE, the modules vitest actually executed for it, so the affected-tests
 * selector (scripts/lib/related-tests.mjs, `pruneWithExecutedMap`) can drop a test the static
 * import closure reaches only through a hub it never loads. Rows land in
 * harness_shared.test_executed_sources (migration 1132), keyed by workspace + test file +
 * recorded sha.
 *
 * What makes a row TRUSTWORTHY, and therefore the three rails below:
 *   • the run must come from a CLEAN checkout — a dirty tree has no sha that describes the
 *     modules that ran, so a dirty run records nothing (the same before/after worktree
 *     snapshot the admin reporter uses; `computeWorktreeDirty`);
 *   • only a PASSED module is recorded — a file that failed or errored part-way may not have
 *     reached every import it would on a green run, and it re-runs anyway;
 *   • the executed set always includes the test file itself, which is how the selector tells a
 *     genuine run of THIS file from a stale or foreign row.
 *
 * Armed by `PC_EXECUTED_SOURCE_MAP_WORKSPACE` (the npm workspace name), stamped by
 * scripts/affected-tests.mjs on the unit vitest tasks it spawns; `defineVitestConfig` wires
 * this reporter AND raises `experimental.importDurations.limit` in the same decision, because
 * vitest reports an EMPTY `importDurations` at its default limit of 0. Optional
 * `PC_EXECUTED_SOURCE_MAP_OUT=<path>` also writes the rows as JSON for replay/inspection, and
 * optional `PC_EXECUTED_SOURCE_MAP_RESULT=<path>` receives one appended JSON line per flush
 * saying what the flush DID (`ExecutedSourceMapResult`) — the durable, runner-readable outcome
 * the stderr log line cannot be, since the gate discards task stderr (WI-10003603).
 *
 * Fail-soft throughout (D-007, same contract as admin-test-runs-reporter.ts): nothing here can
 * change a test outcome, and every write is bounded by a timeout.
 */
import type { Reporter, TestCase, TestModule, TestRunEndReason, TestSpecification, Vitest } from 'vitest/node';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { inputsFilePath, readInputsRecord, PC_EXECUTED_INPUTS_DIR_ENV, type InputsRecord } from './executed-inputs-capture';
import { dirname, isAbsolute, resolve } from 'node:path';
import { classifyReadPaths, normalizeExecutedKey } from './executed-read-paths';
export { classifyReadPaths, normalizeExecutedKey } from './executed-read-paths';
import * as runtimeProof from './runtime-proof.ts';
import { completionSnapshotChunks } from '../../../scripts/lib/completion-snapshot.mjs';
import { appendCompletionCheckpoint, closeCompletionJournal, createCompletionJournal,
  type CompletionJournal, type CompletionJournalView } from '../../../scripts/lib/completion-journal.mjs';

import {
  captureWorktreeSnapshot,
  observeReporterStage,
  closeSharedPgIfUnheld,
  computeWorktreeDirty,
  collectModuleExecution,
  collectTestCases,
  RecordedPopulationCapture,
  retainSharedPg,
  trackSharedPgOperation,
  inferWorkspaceRoot,
  isMutationProbeRun,
  tryGetPg,
  type WorktreeGitSnapshot,
} from './admin-test-runs-reporter';
import type { RecordedTestPopulation, PopulationCaptureStatus, RecordedSourceSubmodules, RecordedSourceBytes } from './execution-details';
import { readViteTransformOptions } from './configuration-snapshot.ts';
import { readAppliedCompilerInputs } from './applied-compiler-inputs.ts';
import { executedSourceMapArmed, PC_EXECUTED_SOURCE_ORIGINAL_META, readExecutedSourceOriginals,
  type ExecutedOriginalSource } from './vitest-config';
import { qualifyLoadedConfigSources, qualifyLoadedMainProcessSources } from './executed-config-load-capture.ts';

export interface ExecutedSourceRow {
  workspaceName: string;
  /** repo-root-relative POSIX path of the test file */
  testFile: string;
  /** repo-root-relative POSIX paths, sorted + de-duplicated, test file included */
  executedModules: string[];
  /** P-009: repo-root-relative paths read at runtime (classified at flush). */
  readPaths?: string[];
  /** P-009: true only when the worker's input capture produced a record for this file. */
  inputsCaptured?: boolean;
  /** P-009: why this pass cannot be reused whatever the drift. */
  opaqueReasons?: string[];
  /** Optional OUT-only diagnostics; never a replacement for the clean-checkout reuse stamp. */
  sourceEvidence?: ExecutedSourceEvidence;
  /** Prospective evaluator argument hashes. Explicit gaps prevent a full-closure claim. */
  moduleEvaluations?: InputsRecord['moduleEvaluations'];
}

export interface ExecutedSourceFlush {
  rows: ExecutedSourceRow[];
  recordedSha: string;
  /** WI-6554700010019324: the object store recordedSha lives in (resolveRecordedGitDir). Every
   *  DELETE this flush runs is scoped to it, so a sibling install's proofs are never touched. */
  recordedGitDir: string;
  runGroupId: string | null;
  /** D-004 rule 5: files that FAILED or ERRORED on this clean run; their pass proofs are retired. */
  retiredFiles?: string[];
  /** Workspace the retirements belong to (rows may be empty when only failures were seen). */
  workspaceName?: string;
  runContext?: string | null;
  runnerIdentity?: string | null;
  reusedPasses?: CandidatePassReceipt[];
}

type CandidatePassReceipt = SelectedPassReceipt & { workerIdentity: string };

// The run context + runner identity a row is stamped with. ONE definition, shared with the
// consumer side (test-pass-reuse-skip.ts re-checks both before skipping a file), so the value
// recorded and the value compared can never drift apart (D-004 rules 1 and 6).
import { executedSourceRunContext, executedSourceRunnerIdentity, projectReuseReceipts, readAppliedReuseSelection,
  REUSE_PROOF_FORMAT, type SelectedPassReceipt } from './test-pass-reuse-skip';
export { executedSourceRunContext, executedSourceRunnerIdentity };

interface ConfigDepsSource {
  vite?: { config?: { configFileDependencies?: unknown; configFile?: unknown } };
  projects?: Array<{ vite?: { config?: { configFileDependencies?: unknown; configFile?: unknown } } }>;
}

/**
 * gate-test-reuse-yield-2026-10-01 P-001: every vitest config this run loaded, plus the files those
 * configs import by RELATIVE path, as absolute paths — vite's `configFileDependencies` of the root
 * project and of each project. Vite bundles a config's relative imports (recorded) and externalizes
 * its bare ones (not recorded); test-pass-reuse.mjs isGlobalRunnerInput explains why the bare ones
 * are covered. Measured 2026-10-01 (vitest 4.1.8, vite 7.3.5): a workspace config yields
 * `[<its config>]`, and one importing `./helper` yields `[<helper>, <its config>]`.
 *
 * @returns sorted unique absolute paths, or null when no config dependency is visible (an unknown
 *          config, which the caller must treat as opaque — never as "no config input").
 */
export function resolveConfigDependencies(ctx: unknown): string[] | null {
  const deps = new Set<string>();
  const add = (v: unknown): void => {
    if (!Array.isArray(v)) return;
    for (const p of v) if (typeof p === 'string' && isAbsolute(p)) deps.add(p);
  };
  try {
    const c = ctx as ConfigDepsSource | null | undefined;
    add(c?.vite?.config?.configFileDependencies);
    for (const project of Array.isArray(c?.projects) ? c.projects : []) add(project?.vite?.config?.configFileDependencies);
  } catch {
    return null; // a getter that throws (server not ready) is an unknown config
  }
  return deps.size > 0 ? [...deps].sort() : null;
}

/** Resolved entrypoints for OUT-only native-load observations. An entrypoint
 * alone is never a dependency population or reusable-pass input closure. */
export function resolveConfigEntries(ctx: unknown): string[] | null {
  const entries = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && isAbsolute(value)) entries.add(value);
  };
  try {
    const source = ctx as ConfigDepsSource | null | undefined;
    add(source?.vite?.config?.configFile);
    for (const project of Array.isArray(source?.projects) ? source.projects : []) add(project?.vite?.config?.configFile);
  } catch { return null; }
  return entries.size ? [...entries].sort() : null;
}

/** Build `isTracked` from `git ls-files` output: a tracked file, or a directory holding one. */
export function trackedPredicate(trackedFiles: Iterable<string>): (rel: string) => boolean {
  const set = new Set<string>();
  for (const f of trackedFiles) {
    if (!f) continue;
    set.add(f);
    let i = f.lastIndexOf('/');
    while (i > 0) {
      const dir = f.slice(0, i);
      if (set.has(dir)) break;
      set.add(dir);
      i = dir.lastIndexOf('/');
    }
  }
  return (rel) => rel === '' || set.has(rel.replace(/\/+$/, ''));
}

/**
 * WI-6554700010019324: the object store a proof's recorded_sha lives in, as the realpath of the
 * checkout's git common dir. A linked worktree (the gate's checkpoint tree, the release checkout)
 * shares its main repository's, so every checkout of one install agrees; a separate clone of the
 * same repository (a pr-drill install) differs, which is what keeps one install's retention from
 * deleting another's proofs. Null when git cannot answer. PINNED equal to resolveRecordedGitDir in
 * scripts/lib/executed-source-map.mjs (the reader side).
 */
export function resolveRecordedGitDir(repoRoot: string): string | null {
  try {
    const out = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
    return out ? realpathSync(out) : null;
  } catch {
    return null;
  }
}

function listTrackedFiles(repoRoot: string): string[] | null {
  try {
    const out = execFileSync('git', ['-C', repoRoot, 'ls-files', '--recurse-submodules', '-z'], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

export { readInputsRecord } from './executed-inputs-capture.ts';

export type ExecutedSourceRowWriter = (flush: ExecutedSourceFlush) => Promise<void>;
export type WorktreeSnapshotReader = () => Promise<WorktreeGitSnapshot>;

/** Rows per INSERT statement: bounds statement size on a 6,500-file workspace. */
export const EXECUTED_SOURCE_MAP_CHUNK = 250;
/** The whole flush is bounded — a stalled database must not hold a green run's exit. */
export const EXECUTED_SOURCE_MAP_FLUSH_TIMEOUT_MS = 20_000;

type ImportDurationLike = { external?: boolean } | undefined;

/** Public Vitest diagnostics stop at collection. Union the final worker observation and
 * make older/unavailable handoffs explicitly opaque rather than claiming a complete radius. */
export function completeModuleImports(
  collection: Record<string, ImportDurationLike> | undefined,
  inputs: InputsRecord | null,
): { imports: Record<string, ImportDurationLike>; reasons: string[] } {
  const imports = { ...collection };
  const final = inputs?.moduleImports;
  if (!final || typeof final !== 'object' || Array.isArray(final) ||
      !inputs?.testFile || final[inputs.testFile]?.external !== false) {
    return { imports, reasons: ['worker-module-imports-unavailable'] };
  }
  for (const [path, info] of Object.entries(final)) {
    if (!isAbsolute(path) || typeof info?.external !== 'boolean') {
      return { imports, reasons: ['worker-module-imports-unavailable'] };
    }
    imports[path] = info;
  }
  return { imports, reasons: [] };
}

/** Parent identity alone cannot establish the interpreter that executed a file. */
export function completeWorkerRuntime(inputs: InputsRecord | null, intendedWorkerIdentity: string | null): string[] {
  const before = runtimeProof.runtimeProofFingerprint?.(inputs?.runtime?.before) ?? null;
  const after = runtimeProof.runtimeProofFingerprint?.(inputs?.runtime?.after) ?? null;
  if (!before || !after || !intendedWorkerIdentity) return ['worker-runtime-unavailable'];
  const reasons: string[] = [];
  if (before !== after) reasons.push('worker-runtime-changed');
  if (`${REUSE_PROOF_FORMAT} ${before}` !== intendedWorkerIdentity ||
      `${REUSE_PROOF_FORMAT} ${after}` !== intendedWorkerIdentity) reasons.push('worker-runtime-mismatch');
  return reasons;
}

/**
 * The executed set for one test module. PURE — exported for the unit test. `importDurations`
 * is the raw `TestModule.diagnostic().importDurations` record (values carry an `external`
 * flag at runtime that the public type omits).
 */
export function collectExecutedModules(
  importDurations: Record<string, ImportDurationLike> | undefined,
  o: { repoRoot: string; testFile: string },
): string[] {
  const out = new Set<string>();
  const self = normalizeExecutedKey(o.testFile, o.repoRoot);
  if (self) out.add(self);
  for (const [key, info] of Object.entries(importDurations ?? {})) {
    if (info && info.external === true) continue;
    const rel = normalizeExecutedKey(key, o.repoRoot);
    if (rel) out.add(rel);
  }
  return [...out].sort();
}

interface SourceFingerprint {
  path: string;
  sha256: string;
  basis?: 'vite-pre-transform';
}

interface CollectedModuleSources {
  sources: SourceFingerprint[];
  reasons: string[];
}

/** Original Vite source-map bytes captured before the test bodies execute. */
export interface CollectedSourceEvidence {
  modules: Map<string, CollectedModuleSources>;
  reasons: string[];
}

export interface ExecutedSourceEvidence {
  schemaVersion: 'vite-collected-source-evidence-v1';
  /** This measures repository worker modules, not native dependencies, runner code or runtime reads. */
  scope: 'repository-worker-vite-original-sources';
  status: 'stable' | 'changed' | 'unknown';
  sources: Array<SourceFingerprint & { currentSha256: string | null }>;
  reasons: string[];
}

interface SourceGraphNode {
  id: string | null;
  meta?: Record<string, unknown>;
  info?: { meta?: Record<string, unknown> };
  transformResult?: { map?: unknown } | null;
}

const sourceHash = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Disk observations AFTER Vite loaded its config, never original loaded-source proof. */
export interface ConfigSourceSnapshots {
  schemaVersion: 'vitest-config-disk-snapshots-v1';
  scope: 'repository-vite-config-dependencies';
  basis: 'reporter-init-disk';
  status: 'unchanged' | 'changed' | 'unknown';
  sources: Array<{ path: string; sha256: string | null; currentSha256: string | null }>;
  reasons: string[];
}

interface ConfigSourceCapture {
  sources: Array<{ path: string; sha256: string | null }>;
  reasons: string[];
}

export function captureConfigSources(
  paths: string[] | null,
  o: { repoRoot: string; readSource?: (absolutePath: string) => Buffer },
): ConfigSourceCapture {
  const sources = new Map<string, string | null>();
  const reasons = new Set<string>();
  const readSource = o.readSource ?? readFileSync;
  if (!paths?.length) reasons.add('config-dependencies-unavailable');
  for (const absolute of paths ?? []) {
    const path = normalizeExecutedKey(absolute, o.repoRoot);
    if (!path) { reasons.add(`config-dependency-outside-repository:${absolute}`); continue; }
    try { sources.set(path, sourceHash(readSource(resolve(o.repoRoot, path)))); }
    catch { sources.set(path, null); reasons.add(`config-source-unreadable:${path}`); }
  }
  return { sources: [...sources].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })),
    reasons: [...reasons].sort() };
}

export function qualifyConfigSources(
  captured: ConfigSourceCapture | undefined,
  o: { repoRoot: string; readSource?: (absolutePath: string) => Buffer },
): ConfigSourceSnapshots {
  const reasons = new Set(captured?.reasons ?? ['config-snapshots-unavailable']);
  const readSource = o.readSource ?? readFileSync;
  let changed = false;
  const sources = (captured?.sources ?? []).map(source => {
    let currentSha256: string | null = null;
    try { currentSha256 = sourceHash(readSource(resolve(o.repoRoot, source.path))); }
    catch { reasons.add(`config-source-unreadable:${source.path}`); }
    if (source.sha256 !== null && currentSha256 !== null && source.sha256 !== currentSha256) {
      changed = true;
      reasons.add(`config-source-changed:${source.path}`);
    }
    return { ...source, currentSha256 };
  });
  if (sources.length === 0) reasons.add('config-sources-unavailable');
  return { schemaVersion: 'vitest-config-disk-snapshots-v1', scope: 'repository-vite-config-dependencies',
    basis: 'reporter-init-disk', status: changed ? 'changed' : reasons.size > 0 ? 'unknown' : 'unchanged',
    sources, reasons: [...reasons].sort() };
}

/**
 * EI-24827847586322829: importDurations grows as tests run. Snapshot this module's existing
 * environment graph at collection, then select the actually reported modules at end. Never
 * reconstruct original bytes from end-of-run disk or a graph entry replaced during the test.
 * This diagnostic is deliberately independent of HEAD and never authorizes database reuse.
 */
export function captureCollectedSources(
  graph: Iterable<SourceGraphNode> | undefined,
  o: { repoRoot: string; readSource?: (absolutePath: string) => Buffer },
): CollectedSourceEvidence {
  const modules = new Map<string, CollectedModuleSources>();
  const readSource = o.readSource ?? readFileSync;
  const reasons: string[] = [];
  if (!graph) return { modules, reasons: ['collection-graph-unavailable'] };
  try {
    for (const node of graph) {
      const rel = node.id && normalizeExecutedKey(node.id, o.repoRoot);
      if (!rel) continue;
      const entry: CollectedModuleSources = { sources: [], reasons: [] };
      const map = node.transformResult?.map as {
        sources?: unknown; sourcesContent?: unknown; sourceRoot?: unknown;
      } | null | undefined;
      const original = node.info?.meta?.[PC_EXECUTED_SOURCE_ORIGINAL_META] as {
        version?: unknown; id?: unknown; sha256?: unknown;
      } | undefined;
      // An erased type-only module has no original map entry. Use the exact transform input
      // receipt when available, never current disk bytes as a substitute for missing originals.
      if ((!map || !Array.isArray(map.sources) || map.sources.length === 0) && original?.version === 1 &&
          typeof original.id === 'string' && normalizeExecutedKey(original.id, o.repoRoot) === rel &&
          typeof original.sha256 === 'string' && /^[a-f0-9]{64}$/.test(original.sha256)) {
        entry.sources.push({ path: rel, sha256: original.sha256, basis: 'vite-pre-transform' });
        try {
          if (sourceHash(readSource(resolve(o.repoRoot, rel))) !== original.sha256) {
            entry.reasons.push(`collection-source-mismatch:${rel}`);
          }
        } catch {
          entry.reasons.push(`collection-source-unreadable:${rel}`);
        }
      } else if (!map || !Array.isArray(map.sources) || !Array.isArray(map.sourcesContent)) {
        entry.reasons.push(`source-map-unavailable:${rel}`);
      } else {
        for (let i = 0; i < map.sources.length; i++) {
          const source = map.sources[i];
          const content = map.sourcesContent[i];
          if (typeof source !== 'string' || typeof content !== 'string' ||
              (map.sourceRoot !== undefined && typeof map.sourceRoot !== 'string')) {
            entry.reasons.push(`source-map-content-unavailable:${rel}`);
            continue;
          }
          const abs = source.startsWith('file://') ? source : resolve(
            dirname(resolve(o.repoRoot, rel)), typeof map.sourceRoot === 'string' ? map.sourceRoot : '', source,
          );
          const path = normalizeExecutedKey(abs, o.repoRoot);
          if (!path) {
            entry.reasons.push(`source-map-path-unresolved:${rel}`);
            continue;
          }
          const sha256 = sourceHash(content);
          entry.sources.push({ path, sha256 });
          try {
            if (sourceHash(readSource(resolve(o.repoRoot, path))) !== sha256) {
              entry.reasons.push(`collection-source-mismatch:${path}`);
            }
          } catch {
            entry.reasons.push(`collection-source-unreadable:${path}`);
          }
        }
        if (!entry.sources.some(source => source.path === rel)) {
          entry.reasons.push(`module-source-unresolved:${rel}`);
        }
      }
      const prior = modules.get(rel);
      if (prior) {
        prior.sources.push(...entry.sources);
        prior.reasons.push(...entry.reasons);
      } else modules.set(rel, entry);
    }
  } catch {
    reasons.push('collection-graph-unreadable');
  }
  return { modules, reasons };
}

/** Compare captured originals with disk; late imports require prospective transform receipts. */
export function qualifyCollectedSources(
  collected: CollectedSourceEvidence | undefined,
  importDurations: Record<string, ImportDurationLike> | undefined,
  o: { repoRoot: string; testFile: string; readSource?: (absolutePath: string) => Buffer;
    originals?: readonly ExecutedOriginalSource[] },
): ExecutedSourceEvidence {
  const reasons = new Set(collected?.reasons ?? ['collection-evidence-unavailable']);
  const fingerprints = new Map<string, SourceFingerprint>();
  const readSource = o.readSource ?? readFileSync;
  if (!importDurations || Object.keys(importDurations).length === 0) reasons.add('import-record-unavailable');
  const modules = collectExecutedModules(importDurations, o);
  const executed = new Set(modules);
  const originals = new Map<string, SourceFingerprint[]>();
  for (const receipt of o.originals ?? []) {
    const path = normalizeExecutedKey(receipt.id, o.repoRoot);
    if (!path || !executed.has(path)) continue; // transformed is not evidence of executed
    if (receipt.version !== 1 || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
      reasons.add(`invalid-transform-receipt:${path}`);
      continue;
    }
    const sources = originals.get(path) ?? [];
    sources.push({ path, sha256: receipt.sha256, basis: 'vite-pre-transform' });
    originals.set(path, sources);
  }
  if (modules.length === 0) reasons.add('repository-modules-unavailable');
  for (const [key, info] of Object.entries(importDurations ?? {})) {
    const path = normalizeExecutedKey(key, o.repoRoot);
    if (path && info?.external === true) reasons.add(`repository-external:${path}`);
  }
  for (const path of modules) {
    const entry = collected?.modules.get(path);
    const prospective = originals.get(path) ?? [];
    if (!entry && prospective.length === 0) {
      reasons.add(`module-not-captured-at-collection:${path}`);
      continue;
    }
    for (const reason of entry?.reasons ?? []) reasons.add(reason);
    for (const source of [...(entry?.sources ?? []), ...prospective]) {
      const previous = fingerprints.get(source.path);
      if (previous && previous.sha256 !== source.sha256) reasons.add(`conflicting-source-maps:${source.path}`);
      else fingerprints.set(source.path, source);
    }
  }
  let changed = false;
  const sources = [...fingerprints.values()].sort((a, b) => a.path.localeCompare(b.path)).map(source => {
    const { path, sha256 } = source;
    let currentSha256: string | null = null;
    try {
      currentSha256 = sourceHash(readSource(resolve(o.repoRoot, path)));
      if (currentSha256 !== sha256) {
        changed = true;
        reasons.add(`source-changed:${path}`);
      }
    } catch {
      reasons.add(`source-unreadable:${path}`);
    }
    return { ...source, currentSha256 };
  });
  return {
    schemaVersion: 'vite-collected-source-evidence-v1',
    scope: 'repository-worker-vite-original-sources',
    status: changed ? 'changed' : reasons.size > 0 ? 'unknown' : 'stable',
    sources,
    reasons: [...reasons].sort(),
  };
}

/** Only a module vitest reports as PASSED is recorded (see the header). */
export function shouldRecordModule(state: string): boolean {
  return state === 'passed';
}

/**
 * Whether the project this module ran in isolates each file's module registry. PURE over the
 * resolved project config, exported for the unit test; an ABSENT flag reads as not isolated,
 * because "cannot tell" must fall toward recording nothing (see onTestModuleEnd).
 */
export function isolatedByConfig(config: { isolate?: unknown } | undefined | null): boolean {
  return config?.isolate === true;
}

function moduleIsIsolated(testModule: TestModule): boolean {
  try {
    return isolatedByConfig((testModule.project as { config?: { isolate?: unknown } } | undefined)?.config);
  } catch {
    return false;
  }
}

/**
 * Default writer, per chunk: replace this run context's row for (workspace, file, sha) with
 * the newest observation (delete + target-less insert, WI-10004880), then retire this
 * runtime's rows at OTHER shas for the same files. A result from another interpreter must never
 * retire this runtime's proofs, even when both run in the same install and context.
 */
export async function writeExecutedSourceRows(
  flush: ExecutedSourceFlush,
  pg?: { sql: (strings: TemplateStringsArray, ...values: (string | null)[]) => Promise<unknown> } | null,
): Promise<void> {
  const handle = pg ?? (await tryGetPg());
  if (!handle) return;
  const { sql } = handle;
  for (let i = 0; i < flush.rows.length; i += EXECUTED_SOURCE_MAP_CHUNK) {
    const chunk = flush.rows.slice(i, i + EXECUTED_SOURCE_MAP_CHUNK);
    // The shared reporter deliberately disables postgres.js type discovery. Raw
    // JS arrays then serialize as scalars, even with a ::text[] SQL cast. Pass
    // scalar JSON instead so both client modes preserve arrays and booleans.
    const files = JSON.stringify(chunk.map((r) => r.testFile));
    const rows = JSON.stringify(chunk.map((r) => ({
      f: r.testFile, m: r.executedModules, r: r.readPaths ?? [],
      c: r.inputsCaptured === true, o: r.opaqueReasons ?? [],
    })));
    const workspaceName = chunk[0]!.workspaceName;
    // WI-10004880: replace only THIS context's row at this sha, then insert with a target-less
    // ON CONFLICT DO NOTHING. The old `ON CONFLICT (workspace_name, test_file, recorded_sha) DO
    // UPDATE SET run_context = EXCLUDED.run_context` let a clean-local run at a gate candidate sha
    // flip the gate's pass proof to clean-local, hiding it from loadReuseProofs. The target-less
    // form is deliberately schema-agnostic: under today's 3-column key a cross-context collision
    // keeps the existing row, and once the key gains run_context both contexts' rows coexist,
    // with no writer change and no deploy-ordering window in which writes fail.
    // WI-6554700010019324: every DELETE here is scoped to recorded_git_dir. Two installs that
    // clone one repository share workspace names and run contexts, so the unscoped form let each
    // install's recording delete the other's proofs (migration 1552).
    await sql`
      DELETE FROM harness_shared.test_executed_sources
       WHERE workspace_name = ${workspaceName}
         AND test_file = ANY(ARRAY(SELECT jsonb_array_elements_text(${files}::text::jsonb)))
         AND recorded_sha = ${flush.recordedSha}
         AND run_context IS NOT DISTINCT FROM ${flush.runContext ?? null}::text
         AND recorded_git_dir = ${flush.recordedGitDir}
         AND runner_identity IS NOT DISTINCT FROM ${flush.runnerIdentity ?? null}::text
    `;
    await sql`
      INSERT INTO harness_shared.test_executed_sources
        (workspace_name, test_file, recorded_sha, executed_modules, module_count, run_group_id,
         read_paths, inputs_captured, opaque_reasons, run_context, runner_identity, recorded_git_dir)
      SELECT ${workspaceName}, u.f, ${flush.recordedSha},
             ARRAY(SELECT jsonb_array_elements_text(u.m::jsonb)),
             jsonb_array_length(u.m::jsonb),
             ${flush.runGroupId},
             ARRAY(SELECT jsonb_array_elements_text(u.r::jsonb)),
             u.c::boolean,
             ARRAY(SELECT jsonb_array_elements_text(u.o::jsonb)),
             ${flush.runContext ?? null},
             ${flush.runnerIdentity ?? null},
             ${flush.recordedGitDir}
        FROM jsonb_to_recordset(${rows}::text::jsonb) AS u(f text, m jsonb, r jsonb, c boolean, o jsonb)
      ON CONFLICT DO NOTHING
    `;
    // Scoped to this run context (plus legacy pre-1236 NULL rows): a clean-local recording must
    // not erase the green-checkpoint's pass proof for the same file, since reuse only ever
    // consumes a proof from its own context (gate-file-level-test-reuse-2026-09-27 D-004 rule 1).
    // Pre-1552 rows (recorded_git_dir NULL) are left alone: nothing says whose they are, and a
    // reader prefers this install's own row over them.
    await sql`
      DELETE FROM harness_shared.test_executed_sources
       WHERE workspace_name = ${workspaceName}
         AND test_file = ANY(ARRAY(SELECT jsonb_array_elements_text(${files}::text::jsonb)))
         AND recorded_sha <> ${flush.recordedSha}
         AND (run_context IS NULL OR run_context IS NOT DISTINCT FROM ${flush.runContext ?? null}::text)
         AND recorded_git_dir = ${flush.recordedGitDir}
         AND runner_identity IS NOT DISTINCT FROM ${flush.runnerIdentity ?? null}::text
    `;
  }
  // D-004 rule 5 applies to this runtime. A Bun failure says nothing about a Node pass. Unknown
  // runtime identity can retire only unknown-identity proofs; absence is never a wildcard.
  if (flush.retiredFiles && flush.retiredFiles.length > 0 && flush.workspaceName) {
    await sql`
      DELETE FROM harness_shared.test_executed_sources
       WHERE workspace_name = ${flush.workspaceName}
         AND test_file = ANY(ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(flush.retiredFiles)}::text::jsonb)))
         AND (recorded_git_dir = ${flush.recordedGitDir} OR recorded_git_dir IS NULL)
         AND runner_identity IS NOT DISTINCT FROM ${flush.runnerIdentity ?? null}::text
    `;
  }
  const reused = flush.reusedPasses;
  if (!reused?.length || !flush.workspaceName || !flush.runGroupId || !flush.runContext || !flush.runnerIdentity) return;
  for (let offset = 0; offset < reused.length; offset += EXECUTED_SOURCE_MAP_CHUNK) {
    const chunk = JSON.stringify(reused.slice(offset, offset + EXECUTED_SOURCE_MAP_CHUNK));
    await sql`
      INSERT INTO harness_shared.test_pass_reuse_candidate_receipts
        (workspace_name, test_file, recorded_sha, run_context, recorded_git_dir, runner_identity,
         original_run_group_id, original_recorded_at, candidate_sha, candidate_run_group_id, candidate_worker_identity)
      SELECT s.workspace_name, s.test_file, s.recorded_sha, s.run_context, s.recorded_git_dir, s.runner_identity,
             s.run_group_id, s.recorded_at, ${flush.recordedSha}, ${flush.runGroupId}, r."workerIdentity"
        FROM jsonb_to_recordset(${chunk}::text::jsonb)
             AS r("testFile" text, "recordedSha" text, "runGroupId" text, "recordedAtMs" bigint, "workerIdentity" text)
        JOIN harness_shared.test_executed_sources s
          ON s.test_file = r."testFile" AND s.recorded_sha = r."recordedSha" AND s.run_group_id = r."runGroupId"
         AND floor(extract(epoch FROM s.recorded_at) * 1000)::bigint = r."recordedAtMs"
       WHERE s.workspace_name = ${flush.workspaceName} AND s.run_context = ${flush.runContext}
         AND s.recorded_git_dir = ${flush.recordedGitDir} AND s.runner_identity = ${flush.runnerIdentity}
         AND s.inputs_captured AND cardinality(s.opaque_reasons) = 0 AND s.test_file = ANY(s.executed_modules)
      ON CONFLICT DO NOTHING
    `;
  }
}

function log(line: string): void {
  process.stderr.write(`[executed-source-map] ${line}\n`);
}

/**
 * What one flush did. `not-persisted` = the run was not clean (a dirty or sha-less checkout) or
 * was armed no-persist (a gate rescue rerun), so nothing it saw may be recorded; `nothing-to-record` = no recordable module and no retirement;
 * `failed` / `timed-out` = the database write did not land (the WI-10003597 class).
 */
export type ExecutedSourceMapOutcome = 'written' | 'failed' | 'timed-out' | 'not-persisted' | 'nothing-to-record';

/** One line of the `PC_EXECUTED_SOURCE_MAP_RESULT` file (JSON, newline-terminated). */
export interface ExecutedSourceMapResult {
  workspaceName: string;
  outcome: ExecutedSourceMapOutcome;
  /** Rows offered to the writer (0 unless the run was clean). */
  rows: number;
  /** Files whose older proofs this flush retires (D-004 rule 5). */
  retired: number;
  skipped: number;
  sha: string | null;
  dirty: boolean;
  /** The writer's error message for `failed`; null otherwise. */
  error: string | null;
  /** Named results from THIS Vitest process, independent of proof persistence.
   * The launcher must snapshot its initial result file before any separate retry. */
  fileResults?: {
    version: 1;
    runnerIdentity: string | null;
    runContext: string;
    runGroupId: string | null;
    files: Array<{ testFile: string; verdict: 'pass' | 'fail' | 'unknown' }>;
  };
}

const RESULT_ERROR_MAX_CHARS = 500;

/** A final passing module is insufficient: skips and retries can hide its first attempt. */
function firstAttemptModuleVerdict(testModule: TestModule, state: string): 'pass' | 'fail' | 'unknown' {
  if (state === 'failed') return 'fail';
  const execution = collectModuleExecution(testModule);
  if (execution?.failed || execution?.collectionFailed) return 'fail';
  let unmeasured = false;
  try {
    if (typeof testModule.children?.allTests !== 'function') return 'unknown';
    for (const test of testModule.children.allTests()) {
      const diagnostic = test.diagnostic();
      if (!diagnostic) { unmeasured = true; continue; }
      // Vitest retries only after a failed attempt. A later pass cannot erase that miss.
      if (diagnostic.flaky === true || diagnostic.retryCount > 0) return 'fail';
      if (!Number.isSafeInteger(diagnostic.retryCount) || diagnostic.retryCount !== 0 ||
          diagnostic.flaky !== false) unmeasured = true;
    }
  } catch {
    return 'unknown';
  }
  return state === 'passed' && execution && execution.passed > 0 && execution.skipped === 0 && !unmeasured
    ? 'pass' : 'unknown';
}

/** Append the flush outcome to the runner's result file. Fail-soft: a lost line is logged. */
export function appendExecutedSourceMapResult(resultPath: string | null, result: ExecutedSourceMapResult): void {
  if (!resultPath) return;
  try {
    const line: ExecutedSourceMapResult = {
      ...result,
      error: result.error === null ? null : result.error.slice(0, RESULT_ERROR_MAX_CHARS),
    };
    appendFileSync(resultPath, `${JSON.stringify(line)}\n`);
  } catch (e) {
    log(`result-file write failed (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * Writes one v1 snapshot document (temporary file, fsync, rename). The reporter no longer writes v1: it
 * appends completion-journal-v1 (WI-6554700010069681). Readers still accept v1, and tests build v1
 * documents with this.
 */
export function writeExecutedSourceMapSnapshot(path: string, payload: unknown): void {
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    for (const chunk of completionSnapshotChunks(payload)) writeFileSync(descriptor, chunk);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
  }
}

/** WI-6554700010069681: completion checkpoints append to one journal per out path; the final append closes it. */
type SnapshotWriter = (path: string, view: CompletionJournalView, options: { final: boolean }) => void | Promise<void>;

/** The default writer: one append-only completion journal (completion-journal-v1) per out path. */
export function createCompletionJournalWriter(): SnapshotWriter {
  const journals = new Map<string, Promise<CompletionJournal>>();
  return async (path, view, { final }) => {
    let journal = journals.get(path);
    if (!journal) {
      journal = createCompletionJournal(path);
      journals.set(path, journal);
      journal.catch(() => journals.delete(path));
    }
    const handle = await journal;
    try {
      await appendCompletionCheckpoint(handle, view, { final });
    } finally {
      if (final) {
        journals.delete(path);
        await closeCompletionJournal(handle);
      }
    }
  };
}

/** How far apart partial completion checkpoint writes run (WI-6554700010069387). */
export interface CompletionCheckpointSpacing {
  /** Minimum time from the end of one partial write to the start of the next. */
  readonly minIntervalMs: number;
  /** The interval is also at least this multiple of the last partial write's measured duration. */
  readonly durationMultiple: number;
}

/**
 * WI-6554700010069387. A partial write re-serializes the WHOLE cumulative snapshot (proof inputs, rows
 * and diagnostics for every file so far): 450-900 MB on gate lanes. Writing after every completion cost
 * O(N^2) bytes, and Vitest awaits reporter hooks before a worker moves on, so workers also waited on
 * those writes; gate lanes ran 6-10x over their estimates. So the first completion is written at once,
 * and each later partial write starts no sooner than max(minIntervalMs, durationMultiple x the last
 * write's duration) after the last one ended. Completions in between ride that write, and their hooks
 * return without waiting for it. Checkpointing then costs at most about 1/(1 + durationMultiple) of the
 * run. A kill can lose up to one interval of completions: they have no COMPLETION_ACK, so resume
 * re-runs them. The final write at run end is never delayed, and it acknowledges what it carries.
 */
export const COMPLETION_CHECKPOINT_SPACING: CompletionCheckpointSpacing =
  Object.freeze({ minIntervalMs: 30_000, durationMultiple: 10 });

/** One partial write per completion, each awaited by that completion's hook: deterministic crash windows. */
export const COMPLETION_CHECKPOINT_EVERY_COMPLETION: CompletionCheckpointSpacing =
  Object.freeze({ minIntervalMs: 0, durationMultiple: 0 });

/** Seams for partial completion checkpoint spacing; production uses the defaults. */
export interface CompletionCheckpointOptions {
  spacing?: CompletionCheckpointSpacing;
  /** Monotonic clock in milliseconds (default: performance.now). */
  now?: () => number;
  /** Resolves once `ms` has elapsed (default: an unref'd timer). Run end cuts the wait short. */
  wait?: (ms: number) => Promise<void>;
}

/** One completed module, as onTestModuleEnd records it. */
type NativeRunFileRecord = { testFile: string; state: string; observedAtMs: number;
  completionId: string;
  projectName: string | null;
  populationCaptureStatus: PopulationCaptureStatus;
  population?: RecordedTestPopulation;
  firstAttemptVerdict: 'pass' | 'fail' | 'unknown';
  proof: { inputs: InputsRecord | null; sourceEvidence: ExecutedSourceEvidence | null };
  execution: ReturnType<typeof collectModuleExecution>; cases: ReturnType<typeof collectTestCases> };

/**
 * WI-6554700010069681: what a module record keeps once a journal append made it durable. Only the
 * acknowledgement and the end-of-run population checks read it again; the proof, execution and cases
 * live in the journal. The journal never re-reads a record it already holds (it appends files past
 * its own count), so these never reach it.
 */
type DurableNativeRunFile = Pick<NativeRunFileRecord,
  'completionId' | 'testFile' | 'projectName' | 'populationCaptureStatus'> & { durable: true; hasPopulation: boolean };

/** The queued partial write that later completions join until it fixes its payload. */
interface QueuedCompletionCheckpoint {
  /** What the queuing completion's hook awaits: the write, or nothing when spacing deferred it. */
  hookWait: Promise<void>;
}

export default class ExecutedSourceMapReporter implements Reporter {
  private readonly armed = executedSourceMapArmed();
  private readonly repoRoot = inferWorkspaceRoot();
  private readonly readWorktreeSnapshot: WorktreeSnapshotReader;
  private readonly writeRows: ExecutedSourceRowWriter;
  private readonly resolveGitDir: (repoRoot: string) => string | null;
  private readonly writeSnapshot: SnapshotWriter;
  private worktreeBefore: Promise<WorktreeGitSnapshot> | null = null;
  private checkpointWrites: Promise<void> = Promise.resolve();
  /** The not-yet-started completion write that later completions join (WI-6554700010069314). */
  private queuedCheckpoint: QueuedCompletionCheckpoint | null = null;
  // Partial-write spacing (WI-6554700010069387): see COMPLETION_CHECKPOINT_SPACING.
  private readonly checkpointSpacing: CompletionCheckpointSpacing;
  private readonly checkpointNow: () => number;
  private readonly checkpointWait: ((ms: number) => Promise<void>) | undefined;
  private checkpointInFlight = false;
  private lastCheckpointEndedAtMs: number | null = null;
  private lastCheckpointDurationMs = 0;
  /** Ends a spaced write's wait early: at run end the final write carries its completions instead. */
  private releaseCheckpointWait: (() => void) | null = null;
  private finalizingCheckpoints = false;
  private acknowledgedCompletionIds = new Set<string>();
  private workerIdentities = new Map<runtimeProof.VitestWorkerProject, string | null>();
  private reuseSelection: { judgedSha: string; runContext: string; runnerIdentity: string; receipts: CandidatePassReceipt[] } | null = null;

  private intendedWorkerIdentity(project: runtimeProof.VitestWorkerProject): string | null {
    const fingerprint = runtimeProof.runtimeProofFingerprint(runtimeProof.captureVitestWorkerProofIdentity({
      root: this.repoRoot, project,
    }));
    return fingerprint ? `${REUSE_PROOF_FORMAT} ${fingerprint}` : null;
  }
  private readonly completionContext = {
    schemaVersion: 1,
    qualificationAttemptId: process.env.PAPERCUSP_CHECKPOINT_QUALIFICATION_ATTEMPT_ID?.trim() || null,
    runGroupId: process.env.PAPERCUSP_TEST_RUN_GROUP ?? null,
    runContext: executedSourceRunContext(),
    runnerIdentity: null as string | null,
    reporterRunnerIdentity: null as string | null,
  };
  private pending: ExecutedSourceRow[] = [];
  private retired: string[] = [];
  private readonly inputsDir = process.env[PC_EXECUTED_INPUTS_DIR_ENV]?.trim() || null;
  private skipped = 0;
  private flushed = false;
  private collectedSources = new WeakMap<TestModule, CollectedSourceEvidence>();
  private populationCapture = new RecordedPopulationCapture(id => normalizeExecutedKey(id, this.repoRoot));
  // OUT diagnostics describe executions, including failed or incomplete ones.
  // They never enter the reusable-pass table or the selector's rows.
  private diagnostics: Array<{ testFile: string; state: string; sourceEvidence: ExecutedSourceEvidence;
    moduleEvaluations?: InputsRecord['moduleEvaluations'] }> = [];
  private fileResults: NonNullable<ExecutedSourceMapResult['fileResults']>['files'] = [];
  // Extend the existing OUT diagnostics with actual reporter outcomes. These
  // observations include failed/skipped runs and never become reusable passes.
  private nativeRun: {
    schemaVersion: 'native-vitest-run-v1';
    scope: 'vitest-reporter-callbacks';
    pid: number; ppid: number; startedAtMs: number; finishedAtMs: number | null;
    terminalHook: 'onTestRunEnd' | 'onExit' | null;
    reason: TestRunEndReason | null; unhandledErrorCount: number | null;
    reportedModulePaths: Array<string | null> | null;
    modulePopulationMatched: boolean;
    selectedPopulationMatched: boolean;
    selectedManifest: { sha256: string; specifications: Array<{
      testFile: string | null; projectName: string | null; pool: string;
      testNamePattern: string | null; testLines: number[] | null; testIds: string[] | null; testTagsFilter: string[] | null;
    }> } | null;
    files: Array<NativeRunFileRecord | DurableNativeRunFile>;
    gaps: string[];
  } | null = null;

  /** WI-6554700010069681: nativeRun.files[0, durableFileCount) are DurableNativeRunFile records. */
  private durableFileCount = 0;

  private completedInputs = new Set<string>();

  private discardInputs(moduleId: string): void {
    // Reporter callbacks run concurrently. Retain the sidecar until the run's
    // final hooks, after the original-result reporter has read the same bytes.
    this.completedInputs.add(moduleId);
  }

  private discardCompletedInputs(): void {
    if (!this.inputsDir) return;
    for (const moduleId of this.completedInputs) {
      try { rmSync(inputsFilePath(this.inputsDir, moduleId), { force: true }); }
      catch { /* a leftover hand-off file is harmless */ }
    }
    this.completedInputs.clear();
  }

  constructor(
    readWorktreeSnapshotOrOptions?: WorktreeSnapshotReader | Record<string, unknown>,
    writeRows?: ExecutedSourceRowWriter,
    resolveGitDir?: (repoRoot: string) => string | null,
    writeSnapshot?: SnapshotWriter,
    checkpointOptions: CompletionCheckpointOptions = {},
  ) {
    // Vitest constructs reporters with its options object; the unit suite injects seams.
    const snapshotReader =
      typeof readWorktreeSnapshotOrOptions === 'function' ? readWorktreeSnapshotOrOptions
        : () => captureWorktreeSnapshot(undefined, undefined, undefined, true);
    this.readWorktreeSnapshot = () => observeReporterStage('executed-source', 'source-snapshot', snapshotReader);
    // A flush timeout releases the reporter lease, but the default writer can
    // still be between SQL chunks. Keep the whole write alive until settlement.
    const rowsWriter = writeRows ?? ((flush: ExecutedSourceFlush) => trackSharedPgOperation(writeExecutedSourceRows(flush)));
    this.writeRows = flush => observeReporterStage('executed-source', 'write-rows', () => rowsWriter(flush));
    this.resolveGitDir = resolveGitDir ?? resolveRecordedGitDir;
    this.writeSnapshot = writeSnapshot ?? createCompletionJournalWriter();
    this.checkpointSpacing = checkpointOptions.spacing ?? COMPLETION_CHECKPOINT_SPACING;
    this.checkpointNow = checkpointOptions.now ?? (() => performance.now());
    this.checkpointWait = checkpointOptions.wait;
  }

  /** WI-10003715: lease on the shared PG client, so the sibling test-runs reporter's concurrent
   *  onTestRunEnd cannot end it while this reporter's chunked flush is still writing. */
  private pgLease: (() => Promise<void>) | null = null;

  /** P-001: absolute paths of the vitest config(s) this run loaded + their relative imports; null = unknown. */
  private configDeps: string[] | null = null;
  private configEntries: string[] | null = null;
  private configSourceCapture: ConfigSourceCapture | undefined;

  async onInit(ctx: Vitest): Promise<void> {
    if (!this.armed) return;
    if (process.env.PAPERCUSP_VERIFIER_RUNTIME_HANDOFF_SHA256)
      await runtimeProof.prepareVerifierRuntimeProof?.(this.repoRoot);
    const reporterRunnerIdentity = executedSourceRunnerIdentity();
    this.completionContext.reporterRunnerIdentity = reporterRunnerIdentity;
    this.completionContext.runnerIdentity = reporterRunnerIdentity;
    this.workerIdentities.clear();
    for (const project of ctx.projects ?? []) this.workerIdentities.set(project, this.intendedWorkerIdentity(project));
    const applied = readAppliedReuseSelection(process.env, () => {});
    this.reuseSelection = null;
    if (applied && Array.isArray(applied.list.receipts) && applied.list.runnerIdentity === reporterRunnerIdentity) {
      const selected = new Map<string, CandidatePassReceipt | null>();
      for (const project of ctx.projects ?? []) {
        const workerIdentity = this.workerIdentities.get(project);
        for (const pass of projectReuseReceipts(applied, this.repoRoot, project.config)) {
          selected.set(pass.testFile, workerIdentity && !selected.has(pass.testFile) ? { ...pass, workerIdentity } : null);
        }
      }
      this.reuseSelection = { judgedSha: applied.list.judgedSha, runContext: applied.list.runContext,
        runnerIdentity: applied.list.runnerIdentity, receipts: [...selected.values()].filter((pass): pass is CandidatePassReceipt => pass !== null) };
    }
    this.configDeps = resolveConfigDependencies(ctx);
    this.configEntries = resolveConfigEntries(ctx);
    this.configSourceCapture = this.armed.outPath
      ? captureConfigSources(this.configDeps, { repoRoot: this.repoRoot }) : undefined;
    this.pgLease ??= retainSharedPg();
    this.worktreeBefore = this.readWorktreeSnapshot().catch(() => ({ commit: null, porcelain: null }));
    this.releaseCheckpointWait?.();
    this.checkpointWrites = Promise.resolve();
    this.queuedCheckpoint = null;
    this.checkpointInFlight = false;
    this.lastCheckpointEndedAtMs = null;
    this.lastCheckpointDurationMs = 0;
    this.finalizingCheckpoints = false;
    this.acknowledgedCompletionIds.clear();
    this.completedInputs.clear();
    this.pending = [];
    this.retired = [];
    this.skipped = 0;
    this.flushed = false;
    this.collectedSources = new WeakMap();
    this.populationCapture = new RecordedPopulationCapture(id => normalizeExecutedKey(id, this.repoRoot));
    this.diagnostics = [];
    this.fileResults = [];
    this.nativeRun = this.armed.outPath ? {
      schemaVersion: 'native-vitest-run-v1', scope: 'vitest-reporter-callbacks',
      pid: process.pid, ppid: process.ppid, startedAtMs: Date.now(), finishedAtMs: null,
      terminalHook: null, reason: null, unhandledErrorCount: null,
      reportedModulePaths: null, modulePopulationMatched: false, selectedPopulationMatched: false,
      selectedManifest: null, files: [], gaps: [],
    } : null;
    // Vitest awaits this hook before discovery. The before observation must
    // finish even when the executed-source reporter is the only one armed.
    await this.worktreeBefore;
  }

  onTestRunStart(specifications: ReadonlyArray<TestSpecification>): void {
    if (!this.nativeRun) return;
    try {
      const selected = specifications.map(specification => ({
        testFile: normalizeExecutedKey(specification.moduleId, this.repoRoot),
        projectName: specification.project.name ?? null,
        pool: specification.pool,
        testNamePattern: specification.testNamePattern?.toString() ?? null,
        testLines: specification.testLines ? [...specification.testLines] : null,
        testIds: specification.testIds ? [...specification.testIds] : null,
        testTagsFilter: specification.testTagsFilter ? [...specification.testTagsFilter] : null,
      })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
      this.nativeRun.selectedManifest = {
        sha256: createHash('sha256').update(JSON.stringify(selected)).digest('hex'),
        specifications: selected,
      };
    } catch {
      this.nativeRun.selectedManifest = null;
      this.nativeRun.gaps.push('selected-module-population-unreadable');
    }
  }

  onTestModuleCollected(testModule: TestModule): void {
    // Fingerprinting has a cost. Only the existing optional diagnostic OUT channel requests it.
    if (!this.armed?.outPath) return;
    this.populationCapture.collected(testModule);
    try {
      const imports = testModule.diagnostic().importDurations as Record<string, ImportDurationLike> | undefined;
      const reported = new Set(collectExecutedModules(imports, { repoRoot: this.repoRoot, testFile: testModule.moduleId }));
      const graph = testModule.viteEnvironment?.moduleGraph.idToModuleMap;
      // The server graph may contain another file's transforms. Those do not establish when
      // THIS file imported a module; a later import must remain a gap even if already cached.
      const nodes = graph && [...graph.values()].filter(node => {
        const path = node.id && normalizeExecutedKey(node.id, this.repoRoot);
        return path && reported.has(path);
      });
      const captured = captureCollectedSources(nodes, { repoRoot: this.repoRoot });
      if (!imports || Object.keys(imports).length === 0) captured.reasons.push('collection-import-record-unavailable');
      this.collectedSources.set(testModule, captured);
    } catch {
      this.collectedSources.set(testModule, { modules: new Map(), reasons: ['collection-graph-unreadable'] });
    }
  }

  onTestCaseReady(test: TestCase): void {
    if (this.nativeRun) this.populationCapture.ready(test);
  }

  async onTestModuleEnd(testModule: TestModule): Promise<void> {
    if (!this.armed) return;
    try {
      let collectionImports: Record<string, ImportDurationLike> | undefined;
      try { collectionImports = testModule.diagnostic().importDurations as typeof collectionImports; } catch { /* unknown */ }
      const inputs = readInputsRecord(this.inputsDir, testModule.moduleId);
      // The Vite environment is read only when a captured compiler-input record exists to bind it to:
      // with neither the OUT channel nor input capture armed, module end must do no graph work.
      const bindsCompilerInputs = Boolean(inputs?.compilerInputs);
      const viteTransformOptions = bindsCompilerInputs ? readViteTransformOptions(testModule.viteEnvironment) : undefined;
      const appliedCompilerInputs = bindsCompilerInputs ? readAppliedCompilerInputs(testModule.viteEnvironment) : undefined;
      if (inputs?.compilerInputs && (viteTransformOptions || appliedCompilerInputs))
        inputs.compilerInputs = { ...inputs.compilerInputs,
          ...(viteTransformOptions ? { viteTransformOptions } : {}),
          ...(appliedCompilerInputs ? { appliedCompilerInputs } : {}) };
      const observed = completeModuleImports(collectionImports, inputs);
      const project = testModule.project;
      if (!this.workerIdentities.has(project)) this.workerIdentities.set(project, this.intendedWorkerIdentity(project));
      const runtimeReasons = completeWorkerRuntime(inputs, this.workerIdentities.get(project) ?? null);
      // Worker evidence gates reuse and retirement. The reporter's independently
      // measured identity describes which process wrote the outcome.
      if (runtimeReasons.length) this.completionContext.runnerIdentity = null;
      let sourceEvidence: ExecutedSourceEvidence | undefined;
      let nativeFile: NativeRunFileRecord | undefined;
      let state = 'error';
      try {
        state = testModule.state();
      } catch {
        /* fail-soft: treat as not recordable */
      }
      const resultFile = normalizeExecutedKey(testModule.moduleId, this.repoRoot);
      if (resultFile) {
        const verdict = firstAttemptModuleVerdict(testModule, state);
        this.fileResults.push({ testFile: resultFile, verdict });
        if (this.nativeRun) {
          const execution = collectModuleExecution(testModule), cases = collectTestCases(testModule);
          const population = this.populationCapture.completed(testModule);
          nativeFile = { testFile: resultFile, state, observedAtMs: Date.now(),
            completionId: randomUUID(), projectName: testModule.project.name ?? null,
            populationCaptureStatus: execution?.collectionFailed ? 'collection-failed'
              : this.populationCapture.status(testModule),
            ...(population && execution && !execution.collectionFailed ? { population } : {}),
            firstAttemptVerdict: verdict, execution, cases,
            proof: { inputs, sourceEvidence: null } };
          this.nativeRun.files.push(nativeFile);
          if (execution === null || cases === null)
            this.nativeRun.gaps.push(`module-cases-unmeasured:${resultFile}`);
        }
      } else this.nativeRun?.gaps.push('module-path-outside-repository');
      if (this.armed.outPath) {
        const testFile = normalizeExecutedKey(testModule.moduleId, this.repoRoot);
        if (testFile) {
          let originals: readonly ExecutedOriginalSource[] | undefined;
          try { originals = readExecutedSourceOriginals(testModule.viteEnvironment); } catch { /* retain collection-only gaps */ }
          sourceEvidence = qualifyCollectedSources(this.collectedSources.get(testModule), observed.imports,
            { repoRoot: this.repoRoot, testFile: testModule.moduleId, originals });
          if (observed.reasons.length) {
            sourceEvidence.status = sourceEvidence.status === 'changed' ? 'changed' : 'unknown';
            sourceEvidence.reasons.push(...observed.reasons);
          }
          if (!moduleIsIsolated(testModule)) {
            sourceEvidence.status = sourceEvidence.status === 'changed' ? 'changed' : 'unknown';
            sourceEvidence.reasons.push('worker-not-isolated');
          }
          this.diagnostics.push({ testFile, state, sourceEvidence,
            ...(inputs?.moduleEvaluations ? { moduleEvaluations: inputs.moduleEvaluations } : {}) });
          if (nativeFile) nativeFile.proof.sourceEvidence = sourceEvidence;
        }
      }
      // Mutation phases can report optional diagnostics and named verdicts, but must never
      // create reusable pass rows or retire ordinary proofs, including from clean baselines.
      if (isMutationProbeRun()) {
        this.discardInputs(testModule.moduleId);
        return;
      }
      if (!shouldRecordModule(state)) {
        this.skipped += 1;
        // D-004 rule 5: a clean-run FAILURE retires this file's older pass proofs, so an older
        // pass can never mask a failure observed since. (Only a definite 'failed' — an
        // unreadable state is not evidence of anything.)
        if (state === 'failed') {
          const failedFile = normalizeExecutedKey(testModule.moduleId, this.repoRoot);
          if (failedFile) this.retired.push(failedFile);
        }
        this.discardInputs(testModule.moduleId);
        return;
      }
      // A NON-ISOLATED file (the pure lane, isolate:false — see vitest-config.ts) shares a
      // fork's module registry with the files before it, so its record describes the FORK,
      // not the file. MEASURED 2026-09-06 (vitest 4.1.8, forks, --isolate=false, three files
      // in one fork): the record ACCUMULATES — the third file's set contained the first two
      // TEST files — so it is a superset (safe to prune on, but it prunes almost nothing) and,
      // should vitest ever reset it per file instead, an UNDER-estimate. Neither is a map of
      // this file: such a file gets no row and stays in the static selection.
      if (!moduleIsIsolated(testModule)) {
        this.skipped += 1;
        return;
      }
      const importDurations = observed.imports;
      const testFile = normalizeExecutedKey(testModule.moduleId, this.repoRoot);
      if (!testFile) return; // outside the repo — never a selectable test
      // No import record at all (limit not raised, or an unsupported pool) is a recording gap,
      // not an empty executed set: a row saying "this test loads nothing" would be a lie the
      // selector might act on. Record nothing.
      if (!importDurations || Object.keys(importDurations).length === 0) {
        this.skipped += 1;
        return;
      }
      const executedModules = collectExecutedModules(importDurations, { repoRoot: this.repoRoot, testFile: testModule.moduleId });
      // P-009: the worker's runtime-inputs record. Absent = inputs unknown = never reusable.
      this.discardInputs(testModule.moduleId);
      // P-001 (proof-v2): the config that ran this file is one of its inputs. Without it the
      // selector could not scope a nested vitest config change to the proofs it affects, so a
      // captured row whose config is unknown is made opaque (never reused) rather than recorded
      // as if the config did not matter.
      const configDeps = inputs !== null ? this.configDeps : [];
      this.pending.push({
        workspaceName: this.armed.workspaceName,
        testFile,
        executedModules,
        inputsCaptured: inputs !== null,
        // Absolute until flush, where classifyReadPaths relativises them against the tracked tree.
        readPaths: [...(inputs?.reads ?? []), ...(configDeps ?? [])],
        opaqueReasons: [...(inputs?.opaque ?? []), ...observed.reasons, ...runtimeReasons,
          ...(configDeps === null ? ['config-deps-unavailable'] : [])],
        ...(sourceEvidence ? { sourceEvidence } : {}),
        ...(this.armed.outPath && inputs?.moduleEvaluations ? { moduleEvaluations: inputs.moduleEvaluations } : {}),
      });
    } catch {
      /* swallow — D-007 */
    } finally {
      try {
        await this.checkpointCompletedModules();
      } catch (error) {
        log(`completion checkpoint failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  private checkpointCompletedModules(): Promise<void> {
    const armed = this.armed;
    // The final write at run end carries every completion; no partial write may race it.
    if (!armed?.outPath || this.finalizingCheckpoints) return Promise.resolve();
    const spaced = this.checkpointSpacing.minIntervalMs > 0 || this.checkpointSpacing.durationMultiple > 0;
    if (!this.hasUnacknowledgedCompletion()) return spaced ? Promise.resolve() : this.checkpointWrites;
    // WI-6554700010069314: copy the cumulative payload when a write STARTS, never when a completion
    // queues one. Completions that arrive while a write is in flight all join the single write queued
    // behind it, so one copy is held per write in flight however large the burst. Each copy reached
    // hundreds of MB on gate lanes, and one copy per queued completion exhausted the 4 GB heap.
    if (this.queuedCheckpoint) return this.queuedCheckpoint.hookWait;
    // WI-6554700010069387: Vitest awaits this hook before the worker moves on, so a hook waits only for
    // a write that starts now. A write deferred by spacing (one is in flight, or the last one ended
    // inside the interval) carries this completion later, and the hook returns at once.
    const deferred = spaced && (this.checkpointInFlight || this.checkpointDueInMs() > 0);
    const queued: QueuedCompletionCheckpoint = { hookWait: Promise.resolve() };
    const write = this.checkpointWrites.then(async () => {
      // The previous write has ended, so its measured duration sets this write's interval.
      const waitMs = spaced ? this.checkpointDueInMs() : 0;
      if (waitMs > 0 && !this.finalizingCheckpoints) {
        log(`completion checkpoint spaced ${Math.ceil(waitMs)}ms after a ${Math.round(this.lastCheckpointDurationMs)}ms write`);
        await this.waitForCheckpointInterval(waitMs);
      }
      // From here on a new completion must queue another write: this one's payload is fixed now.
      if (this.queuedCheckpoint === queued) this.queuedCheckpoint = null;
      if (this.finalizingCheckpoints || !this.hasUnacknowledgedCompletion()) return;
      await this.timedCompletionCheckpoint(armed);
    }).catch(error => {
      log(`completion checkpoint failed (${error instanceof Error ? error.message : String(error)})`);
    });
    if (!deferred) queued.hookWait = write;
    this.queuedCheckpoint = queued;
    this.checkpointWrites = write;
    return queued.hookWait;
  }

  /** Milliseconds until the next partial write may start; zero or less means it may start now. */
  private checkpointDueInMs(): number {
    if (this.lastCheckpointEndedAtMs === null) return 0;
    const { minIntervalMs, durationMultiple } = this.checkpointSpacing;
    const intervalMs = Math.max(minIntervalMs, durationMultiple * this.lastCheckpointDurationMs);
    return this.lastCheckpointEndedAtMs + intervalMs - this.checkpointNow();
  }

  private async waitForCheckpointInterval(ms: number): Promise<void> {
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    this.releaseCheckpointWait = release;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = this.checkpointWait ? this.checkpointWait(ms)
      : new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); });
    try {
      await Promise.race([elapsed, released]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.releaseCheckpointWait === release) this.releaseCheckpointWait = null;
    }
  }

  private async timedCompletionCheckpoint(armed: NonNullable<ReturnType<typeof executedSourceMapArmed>>): Promise<void> {
    const startedAtMs = this.checkpointNow();
    this.checkpointInFlight = true;
    try {
      await this.writeCompletionCheckpoint(armed);
    } finally {
      const endedAtMs = this.checkpointNow();
      this.checkpointInFlight = false;
      this.lastCheckpointEndedAtMs = endedAtMs;
      this.lastCheckpointDurationMs = Math.max(0, endedAtMs - startedAtMs);
    }
  }

  private hasUnacknowledgedCompletion(): boolean {
    return !!this.nativeRun?.files.some(file => !this.acknowledgedCompletionIds.has(file.completionId));
  }

  private async writeCompletionCheckpoint(armed: NonNullable<ReturnType<typeof executedSourceMapArmed>>): Promise<void> {
    const nativeRunState = this.nativeRun;
    if (!armed.outPath || !nativeRunState) return;
    // Synchronous with the write start: every completion recorded so far is in this payload.
    // WI-6554700010069671: freeze the cumulative state STRUCTURALLY, never by deep copy. The
    // reporter only appends to these arrays and rebinds nativeRun scalars; rows, diagnostics and
    // file records are complete when pushed (onTestModuleEnd sets proof.sourceEvidence before it
    // yields, and flushPending awaits checkpointWrites before it mutates rows). Copying the
    // containers therefore fixes this write's population while the records stay shared. The
    // former structuredClone duplicated the whole cumulative state once per write (GBs on gate
    // lanes): it was the allocation that killed the lane-stateful Vitest main process at the
    // 4 GB heap limit (gate run 87f675e2, stack ends in node::worker::Message::Deserialize).
    const payload = {
      workspaceName: armed.workspaceName,
      rows: [...this.pending],
      diagnostics: [...this.diagnostics],
      nativeRun: { ...nativeRunState, files: [...nativeRunState.files], gaps: [...nativeRunState.gaps] },
      skipped: this.skipped,
      configSources: qualifyConfigSources(this.configSourceCapture, { repoRoot: this.repoRoot }),
      configLoadedSources: qualifyLoadedConfigSources(this.configDeps, this.repoRoot, this.configEntries),
      mainProcessLoadedSources: qualifyLoadedMainProcessSources(this.configDeps, this.repoRoot, this.configEntries),
      completionCheckpoint: {
        ...this.completionContext,
        state: 'partial' as const,
        noPersist: armed.noPersist,
      },
    };
    const before = this.worktreeBefore ? await this.worktreeBefore : null;
    const after = await this.readWorktreeSnapshot();
    // WI-6554700010069681: the journal stores each file once, with its per-file proof-context half,
    // and derives per-file sourceBytes, sourceSubmodules and the shared half from these fields on read.
    const view: CompletionJournalView = {
      ...payload,
      recordedSha: after.commit,
      sourceSnapshot: before,
      recordedGitDir: this.resolveGitDir(this.repoRoot),
      worktreeDirty: before === null || computeWorktreeDirty(before, after),
      sourceBytes: { schemaVersion: 'source-byte-observation-v1',
        before: before?.sourceBytes ?? null, after: after.sourceBytes ?? null },
      sourceSubmodules: { schemaVersion: 'submodule-checkouts-v1',
        before: before?.submodules ?? null, after: after.submodules ?? null },
    };
    await observeReporterStage('executed-source', 'completion-snapshot', async () => {
      await this.writeSnapshot(armed.outPath!, view, { final: false });
    });
    // Acknowledge only completions this payload carried; later ones ride the next write.
    this.acknowledgeCarriedCompletions(payload.nativeRun.files, armed.outPath);
    this.retainDurableFiles(payload.nativeRun.files.length);
  }

  /**
   * WI-6554700010069681: the append above made files[0, count) durable, so the main process stops
   * holding their proof, execution and cases (the lane-stateful run held ~900 MB of them). Elements are
   * REPLACED, never removed or mutated: the journal counts files by position, and a write still in
   * flight serializes the full records through its own container copy.
   */
  private retainDurableFiles(count: number): void {
    const files = this.nativeRun?.files;
    if (!files) return;
    const end = Math.min(count, files.length);
    for (let index = this.durableFileCount; index < end; index += 1) {
      const file = files[index]!;
      if ('durable' in file) continue;
      files[index] = { durable: true, completionId: file.completionId, testFile: file.testFile,
        projectName: file.projectName, populationCaptureStatus: file.populationCaptureStatus,
        hasPopulation: !!file.population };
    }
    this.durableFileCount = Math.max(this.durableFileCount, end);
  }

  private acknowledgeCarriedCompletions(files: ReadonlyArray<{ completionId: string }>, outPath: string): void {
    const completionIds = files.map(file => file.completionId)
      .filter(completionId => !this.acknowledgedCompletionIds.has(completionId));
    for (const completionId of completionIds) this.acknowledgedCompletionIds.add(completionId);
    if (completionIds.length)
      log(`COMPLETION_ACK ids=${JSON.stringify(completionIds)} path=${JSON.stringify(outPath)}`);
  }

  private async flushPending(completedSuccessfully = false): Promise<void> {
    if (!this.armed || this.flushed) return;
    this.flushed = true;
    this.discardCompletedInputs();
    // The final write below carries every completion. A spaced partial write that has not started is
    // skipped, never waited out; one already writing finishes first, so its rename cannot land after ours.
    this.finalizingCheckpoints = true;
    this.releaseCheckpointWait?.();
    await observeReporterStage('executed-source', 'completion-checkpoints', () => this.checkpointWrites);
    const rows = this.pending.splice(0);
    for (const [project, identity] of this.workerIdentities) {
      if (!identity || this.intendedWorkerIdentity(project) !== identity) this.completionContext.runnerIdentity = null;
    }
    if (executedSourceRunnerIdentity() !== this.completionContext.reporterRunnerIdentity) {
      this.completionContext.reporterRunnerIdentity = null;
      this.completionContext.runnerIdentity = null;
    }
    if (!this.completionContext.runnerIdentity) {
      for (const row of rows) row.opaqueReasons = [...new Set([
        ...(row.opaqueReasons ?? []), 'worker-runtime-unavailable',
      ])];
    }
    let worktreeDirty = true;
    let recordedSha: string | null = null;
    let sourceSubmodules: RecordedSourceSubmodules = { schemaVersion: 'submodule-checkouts-v1', before: null, after: null };
    let sourceBytes: RecordedSourceBytes = { schemaVersion: 'source-byte-observation-v1', before: null, after: null };
    try {
      const before = this.worktreeBefore ? await this.worktreeBefore : await this.readWorktreeSnapshot();
      const after = await this.readWorktreeSnapshot();
      worktreeDirty = computeWorktreeDirty(before, after);
      recordedSha = after.commit;
      sourceSubmodules = { schemaVersion: 'submodule-checkouts-v1',
        before: before.submodules ?? null, after: after.submodules ?? null };
      sourceBytes = { schemaVersion: 'source-byte-observation-v1',
        before: before.sourceBytes ?? null, after: after.sourceBytes ?? null };
    } catch {
      worktreeDirty = true; // no proof of stability is dirty, never a false clean
    }
    const summary = `ws=${this.armed.workspaceName} rows=${rows.length} skipped=${this.skipped} sha=${recordedSha ?? 'unknown'} dirty=${worktreeDirty}`;
    // nativeRun exists exactly when outPath does (onTestRunStart); the journal needs it.
    if (this.armed.outPath && this.nativeRun) {
      try {
        // WI-6554700010069681: the terminal append; files a partial append already made durable are not rewritten.
        await this.writeSnapshot(
          this.armed.outPath,
          { workspaceName: this.armed.workspaceName, recordedSha, worktreeDirty,
            recordedGitDir: this.resolveGitDir(this.repoRoot),
            completionCheckpoint: {
              ...this.completionContext,
              state: this.nativeRun.terminalHook === 'onTestRunEnd' ? 'terminal' : 'partial',
              noPersist: this.armed.noPersist,
            },
            skipped: this.skipped, rows, diagnostics: this.diagnostics,
            nativeRun: this.nativeRun, sourceSubmodules, sourceBytes,
            configSources: qualifyConfigSources(this.configSourceCapture, { repoRoot: this.repoRoot }),
            configLoadedSources: qualifyLoadedConfigSources(this.configDeps, this.repoRoot, this.configEntries),
            mainProcessLoadedSources: qualifyLoadedMainProcessSources(this.configDeps, this.repoRoot, this.configEntries) },
          { final: true },
        );
        // Completions a spaced partial write had not yet carried are durable now.
        this.acknowledgeCarriedCompletions(this.nativeRun.files, this.armed.outPath);
      } catch (e) {
        log(`out-file write failed (${e instanceof Error ? e.message : String(e)}) ${summary}`);
      }
    }
    const retiredFiles = [...new Set(this.retired.splice(0))].sort();
    const armed = this.armed;
    const report = (outcome: ExecutedSourceMapOutcome, error: string | null = null): void =>
      appendExecutedSourceMapResult(armed.resultPath, {
        workspaceName: armed.workspaceName,
        outcome,
        rows: rows.length,
        retired: retiredFiles.length,
        skipped: this.skipped,
        sha: recordedSha,
        dirty: worktreeDirty,
        error,
        fileResults: {
          version: 1,
          runnerIdentity: this.completionContext.runnerIdentity,
          runContext: executedSourceRunContext(),
          runGroupId: process.env.PAPERCUSP_TEST_RUN_GROUP ?? null,
          files: [...this.fileResults],
        },
      });
    const selection = this.reuseSelection;
    const observedFiles = new Set(this.fileResults.map(result => result.testFile));
    const reusedPasses = completedSuccessfully && !isMutationProbeRun() && selection && recordedSha === selection.judgedSha &&
      executedSourceRunContext() === selection.runContext && selection.runnerIdentity === this.completionContext.runnerIdentity &&
      process.env.PAPERCUSP_TEST_RUN_GROUP?.trim()
      ? selection.receipts.filter(receipt => !observedFiles.has(receipt.testFile)) : [];
    if (rows.length === 0 && retiredFiles.length === 0 && reusedPasses.length === 0) {
      log(`nothing to record ${summary}`);
      report('nothing-to-record');
      return;
    }
    // EI-24542010215430349: a rescue rerun runs armed (so a capture-caused red reproduces there
    // instead of passing unarmed) but is not a suite run — nothing it saw becomes a proof, and it
    // retires nothing either. Checked before the clean/dirty verdict so a CLEAN rerun is covered.
    if (armed.noPersist) {
      log(`NOT persisted — no-persist (rescue rerun) ${summary}`);
      report('not-persisted');
      return;
    }
    if (worktreeDirty || !recordedSha) {
      log(`NOT persisted — dirty or sha-less checkout has no sha that describes what ran ${summary}`);
      report('not-persisted');
      return;
    }
    // WI-6554700010019324: an unscoped write could not be told apart from a sibling install's, and
    // its DELETEs could not be scoped, so a row with no object store is never written.
    const recordedGitDir = this.resolveGitDir(this.repoRoot);
    if (!recordedGitDir) {
      log(`NOT persisted — git common dir unresolvable, so the rows cannot be scoped to this install ${summary}`);
      report('not-persisted');
      return;
    }
    // P-009: relativise each captured read and split tracked inputs from opaque untracked reads.
    if (rows.some((r) => r.inputsCaptured)) {
      const tracked = listTrackedFiles(this.repoRoot);
      const isTracked = tracked ? trackedPredicate(tracked) : null;
      for (const row of rows) {
        if (!row.inputsCaptured) continue;
        if (!isTracked) {
          row.readPaths = [];
          row.opaqueReasons = [...(row.opaqueReasons ?? []), 'tracked-list-unavailable'];
          continue;
        }
        const c = classifyReadPaths(row.readPaths ?? [], { repoRoot: this.repoRoot, isTracked, exists: existsSync });
        row.readPaths = c.readPaths;
        row.opaqueReasons = [...new Set([...(row.opaqueReasons ?? []), ...c.opaqueReasons])].sort();
      }
    }
    const runGroupId = process.env.PAPERCUSP_TEST_RUN_GROUP ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race<{ outcome: ExecutedSourceMapOutcome; error: string | null }>([
      this.writeRows({
        // Source diagnostics belong only to OUT. Preserve the existing persisted row contract.
        rows: rows.map(({ sourceEvidence: _sourceEvidence, moduleEvaluations: _moduleEvaluations, ...row }) => row),
        recordedSha,
        recordedGitDir,
        runGroupId,
        retiredFiles,
        ...(reusedPasses.length ? { reusedPasses } : {}),
        workspaceName: armed.workspaceName,
        runContext: executedSourceRunContext(),
        runnerIdentity: this.completionContext.runnerIdentity,
      }).then(
        () => ({ outcome: 'written' as const, error: null }),
        (e: unknown) => ({ outcome: 'failed' as const, error: e instanceof Error ? e.message : String(e) }),
      ),
      new Promise((r) => {
        timer = setTimeout(r, EXECUTED_SOURCE_MAP_FLUSH_TIMEOUT_MS, { outcome: 'timed-out' as const, error: null });
      }),
    ]);
    if (timer) clearTimeout(timer);
    // The stderr wording predates the result file and is kept verbatim for anyone grepping it.
    const logged =
      settled.outcome === 'failed' ? `failed (${settled.error})` : settled.outcome === 'timed-out' ? 'timed out' : 'written';
    log(`${logged} ${summary}`);
    report(settled.outcome, settled.error);
  }

  async onTestRunEnd(
    testModules?: ReadonlyArray<TestModule>,
    unhandledErrors?: ReadonlyArray<unknown>,
    reason?: TestRunEndReason,
  ): Promise<void> {
    return observeReporterStage('executed-source', 'onTestRunEnd', async () => {
    try {
      if (this.nativeRun && !this.flushed) {
        this.nativeRun.finishedAtMs = Date.now();
        this.nativeRun.terminalHook = 'onTestRunEnd';
        this.nativeRun.reason = reason ?? null;
        this.nativeRun.unhandledErrorCount = unhandledErrors?.length ?? null;
        if (!unhandledErrors) this.nativeRun.gaps.push('run-errors-unobserved');
        try {
          this.nativeRun.reportedModulePaths = testModules?.map(module =>
            normalizeExecutedKey(module.moduleId, this.repoRoot)) ?? null;
        } catch {
          this.nativeRun.gaps.push('terminal-module-population-unreadable');
        }
        const reported = this.nativeRun.reportedModulePaths;
        // Compare multisets: repeated files from separate projects are distinct
        // observations, and a missing callback cannot disappear through a Set.
        this.nativeRun.modulePopulationMatched = reported !== null && reported.every(path => path !== null) &&
          JSON.stringify([...reported].sort()) ===
            JSON.stringify(this.nativeRun.files.map(file => file.testFile).sort());
        const selected = this.nativeRun.selectedManifest?.specifications;
        // Same-file runs in different projects are distinct. Compare multisets
        // to the independently frozen selection, never just completed paths.
        this.nativeRun.selectedPopulationMatched = !!selected?.length
          && selected.every(spec => spec.testFile !== null && spec.projectName !== null)
          && this.nativeRun.modulePopulationMatched
          && this.nativeRun.files.every(file => file.populationCaptureStatus === 'captured'
            && ('durable' in file ? file.hasPopulation : !!file.population))
          && JSON.stringify(selected.map(spec => JSON.stringify([spec.projectName, spec.testFile])).sort())
            === JSON.stringify(this.nativeRun.files.map(file => JSON.stringify([file.projectName, file.testFile])).sort());
        if (!this.nativeRun.modulePopulationMatched) this.nativeRun.gaps.push('terminal-module-population-unmatched');
        if (!reason) this.nativeRun.gaps.push('run-end-reason-unobserved');
        if (!this.nativeRun.files.length) this.nativeRun.gaps.push('no-module-results');
      }
      await this.flushPending(reason === 'passed' && unhandledErrors?.length === 0);
    } catch {
      /* swallow — D-007 */
    } finally {
      await observeReporterStage('executed-source', 'pg-release', this.pgLease ?? closeSharedPgIfUnheld);
    }
    });
  }

  async onExit(): Promise<void> {
    return observeReporterStage('executed-source', 'onExit', async () => {
    try {
      if (this.nativeRun && !this.flushed) {
        this.nativeRun.finishedAtMs = Date.now();
        this.nativeRun.terminalHook = 'onExit';
        this.nativeRun.gaps.push('run-end-unobserved');
      }
      await this.flushPending();
    } catch {
      /* swallow — D-007 */
    } finally {
      await observeReporterStage('executed-source', 'pg-release', this.pgLease ?? closeSharedPgIfUnheld);
    }
    });
  }
}

/** Resolve a possibly-relative path against the repo root (used by the replay tooling). */
export function resolveInRepo(p: string, repoRoot = inferWorkspaceRoot()): string {
  return resolve(repoRoot, p);
}
