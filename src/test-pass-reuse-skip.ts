// Per-test-file PASS reuse — the vitest side (gate-file-level-test-reuse-2026-09-27 P-008,
// WI-10003476).
//
// scripts/affected-tests.mjs decides which selected test files still hold a valid pass proof at
// the judged sha (scripts/lib/test-pass-reuse.mjs, D-004) and hands the result to the
// workspace's vitest config as a content-addressed JSON file named by PC_TEST_REUSE_SKIP_LIST.
// This module turns that file into `exclude` entries.
//
// It re-checks the two proof properties that only the RUNNING vitest can see: the run context
// (green-checkpoint vs clean-local) and the runner identity (node version/platform/arch of the
// process that will execute the files, which forked workers inherit). The selector computed its
// identity from a probe of the node its task would spawn; if that guess was wrong the list is
// dropped here and every file runs. Every failure mode runs MORE tests, never fewer.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import * as runtimeProof from './runtime-proof.ts';
import { inferWorkspaceRoot } from './admin-test-runs-reporter.ts';

export const PC_TEST_REUSE_SKIP_LIST_ENV = 'PC_TEST_REUSE_SKIP_LIST';
export const REUSE_SKIP_LIST_SCHEMA = 1;

// Separate from pass reuse: this channel only resumes an explicitly armed integration task
// after a parent watchdog interruption. Its rows are not pass proofs and never enter the cache.
export const PC_TEST_PARTIAL_SKIP_LIST_ENV = 'PC_TEST_PARTIAL_SKIP_LIST';
export const PARTIAL_SKIP_LIST_SCHEMA = 1;

/** The runner class a pass proof belongs to; reuse only consumes its own context (D-004 rule 1). */
export function executedSourceRunContext(env: NodeJS.ProcessEnv = process.env): string {
  return env.GREEN_CHECKPOINT === '1' ? 'green-checkpoint' : 'clean-local';
}

/**
 * Proof format (EI-25597096188717078): proof-v3 requires final worker imports, so old
 * collection-only proof-v2 rows cannot exclude tests. It also records, in readPaths,
 * the vitest config that ran the file plus its relative imports (executed-source-map-reporter.ts),
 * so the selector treats a nested vitest config as a per-proof input rather than a global one.
 * PINNED equal to scripts/lib/test-pass-reuse.mjs REUSE_PROOF_FORMAT (the selector side).
 */
export const REUSE_PROOF_FORMAT = 'proof-v3';

/** The recorder and skip consumer measure themselves, including actual Node/Bun identity. */
export function executedSourceRunnerIdentity(): string | null {
  // The helper and this package can commit separately. An older guarded helper
  // means no reusable identity, rather than an ESM missing-export failure.
  const fingerprint = runtimeProof.runtimeProofFingerprint?.(runtimeProof.captureCurrentRuntimeProofIdentity?.({
    root: inferWorkspaceRoot(),
  }) ?? null) ?? null;
  return fingerprint ? `${REUSE_PROOF_FORMAT} ${fingerprint}` : null;
}

export interface ReuseSkipList {
  schema: number;
  /** Workspace-relative POSIX test paths whose pass proof is still valid. */
  files: string[];
  runContext: string;
  runnerIdentity: string;
  judgedSha: string;
  receipts?: unknown;
}

export interface SelectedPassReceipt {
  testFile: string;
  recordedSha: string;
  runGroupId: string;
  recordedAtMs: number;
}

export interface AppliedReuseSelection {
  list: ReuseSkipList;
  digest: string;
}

/** The selector names files relative to the workspace, the source map relative
 * to the repository. Require the exact exclusion that the project installed. */
export function projectReuseReceipts(selection: AppliedReuseSelection, repoRoot: string,
  project: { root: string; exclude: readonly string[]; provide?: Record<string, unknown> }): SelectedPassReceipt[] {
  if (project.provide?.papercuspTestLayer !== 'unit' ||
      project.provide.papercuspReuseSelection !== selection.digest ||
      !Array.isArray(selection.list.receipts) || !isAbsolute(project.root)) return [];
  const prefix = relative(repoRoot, project.root).split(sep).join('/');
  if (isAbsolute(prefix) || prefix === '..' || prefix.startsWith('../')) return [];
  const excluded = new Set(project.exclude);
  const selected = new Set(selection.list.files.filter(file =>
    file.split('/').every(segment => segment && segment !== '.' && segment !== '..') &&
    excluded.has(escapeGlobLiteral(file))).map(file => prefix ? prefix + '/' + file : file));
  const receipts = new Map<string, SelectedPassReceipt | null>();
  for (const entry of selection.list.receipts) {
    if (!entry || !selected.has(entry.testFile)) continue;
    const valid = typeof entry.recordedSha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.recordedSha) &&
      typeof entry.runGroupId === 'string' && entry.runGroupId.trim() && Number.isSafeInteger(entry.recordedAtMs) && entry.recordedAtMs > 0;
    receipts.set(entry.testFile, valid && !receipts.has(entry.testFile) ? {
      testFile: entry.testFile, recordedSha: entry.recordedSha, runGroupId: entry.runGroupId, recordedAtMs: entry.recordedAtMs,
    } : null);
  }
  return [...receipts.values()].filter((receipt): receipt is SelectedPassReceipt => receipt !== null);
}

export type ReuseSkipDecision =
  | { applied: true; exclude: string[]; skipped: number }
  | { applied: false; reason: string; exclude: [] };

/** Escape picomatch/tinyglobby metacharacters so a path is matched literally. */
export function escapeGlobLiteral(p: string): string {
  return p.replace(/[\\*?[\]{}()!+@]/g, (c) => `\\${c}`);
}

/** Parse and validate a skip list body. Throws on a malformed list. */
export function parseReuseSkipList(body: string): ReuseSkipList {
  const parsed: unknown = JSON.parse(body);
  const o = parsed as Partial<ReuseSkipList> | null;
  if (
    !o ||
    typeof o !== 'object' ||
    o.schema !== REUSE_SKIP_LIST_SCHEMA ||
    !Array.isArray(o.files) ||
    !o.files.every((f) => typeof f === 'string' && f.length > 0) ||
    typeof o.runContext !== 'string' ||
    typeof o.runnerIdentity !== 'string' ||
    typeof o.judgedSha !== 'string'
  ) {
    throw new Error(`not a schema-${REUSE_SKIP_LIST_SCHEMA} reuse skip list`);
  }
  return o as ReuseSkipList;
}

/**
 * Decide the extra `exclude` entries for a skip list. PURE — the rule is unit-tested without
 * spawning vitest. A list recorded for another run context or runner identity is declined.
 */
export function decideReuseSkip(
  list: ReuseSkipList,
  here: { runContext: string; runnerIdentity: string | null },
): ReuseSkipDecision {
  if (!here.runnerIdentity || !list.runnerIdentity) {
    return { applied: false, reason: 'runtime identity unavailable', exclude: [] };
  }
  if (list.runContext !== here.runContext) {
    return { applied: false, reason: `run context ${list.runContext} != ${here.runContext}`, exclude: [] };
  }
  if (list.runnerIdentity !== here.runnerIdentity) {
    return {
      applied: false,
      reason: `runner identity "${list.runnerIdentity}" != "${here.runnerIdentity}"`,
      exclude: [],
    };
  }
  const files = normalizeReuseSkipFiles(list.files);
  return { applied: true, exclude: files.map(escapeGlobLiteral), skipped: files.length };
}

/** Workspace-relative POSIX form, de-duplicated and sorted: how skip-list files are compared. */
export function normalizeReuseSkipFiles(files: Iterable<string>): string[] {
  return [...new Set([...files].map((f) => f.replaceAll('\\', '/').replace(/^\.\//, '')))].sort();
}

/**
 * Resolve the reuse `exclude` entries for this vitest invocation from the env channel. Fail-soft
 * toward running everything: no channel, an unreadable/malformed list, or a declined list all
 * return [].
 */
export function resolveReuseSkipExclude(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): string[] {
  return resolveReuseSkipFiles(env, log).map(escapeGlobLiteral);
}

/** Read the source-bound partial-resume channel; malformed input runs every file. */
export function resolvePartialResumeSkipExclude(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): string[] {
  if (env.AFFECTED_PARTIAL_RESUME !== '1') return [];
  const path = env[PC_TEST_PARTIAL_SKIP_LIST_ENV]?.trim();
  if (!path) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      schema?: unknown; taskKey?: unknown; sourceCommit?: unknown; sourceDigest?: unknown;
      runnerIdentity?: unknown; files?: unknown;
    };
    if (parsed.schema !== PARTIAL_SKIP_LIST_SCHEMA || typeof parsed.taskKey !== 'string' ||
        typeof parsed.sourceCommit !== 'string' || typeof parsed.sourceDigest !== 'string' ||
        typeof parsed.runnerIdentity !== 'string' || !parsed.runnerIdentity ||
        parsed.runnerIdentity !== executedSourceRunnerIdentity() ||
        !Array.isArray(parsed.files) || !parsed.files.every((file) => typeof file === 'string' && file.length > 0)) {
      throw new Error(`not a schema-${PARTIAL_SKIP_LIST_SCHEMA} partial skip list`);
    }
    const files = normalizeReuseSkipFiles(parsed.files);
    log(`[partial-test-resume] skipping ${files.length} completed file(s) for ${parsed.taskKey} — partial run remains non-green`);
    return files.map(escapeGlobLiteral);
  } catch (error) {
    log(`[partial-test-resume] UNREADABLE ${path} (${error instanceof Error ? error.message : String(error)}) — running every file`);
    return [];
  }
}

/**
 * The LITERAL workspace-relative files this invocation's skip list excludes: the same decision
 * resolveReuseSkipExclude makes (it is built on this), for a caller that must know the excluded
 * set before vitest runs. scripts/run-vitest-pure-lane.mjs sizes its shards from the files left
 * to run and passes an all-reused lane without spawning vitest (gate-test-reuse-yield-2026-10-01
 * P-006, D-005). Returns [] whenever vitest would skip nothing.
 */
export function resolveReuseSkipFiles(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): string[] {
  return readAppliedReuseSelection(env, log)?.list.files ?? [];
}

export function readAppliedReuseSelection(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): AppliedReuseSelection | null {
  const listPath = env[PC_TEST_REUSE_SKIP_LIST_ENV]?.trim();
  if (!listPath) return null;
  let list: ReuseSkipList;
  let body: string;
  try {
    body = readFileSync(listPath, 'utf8');
    list = parseReuseSkipList(body);
  } catch (error) {
    log(
      `[test-pass-reuse] UNREADABLE ${listPath} (${error instanceof Error ? error.message : String(error)}) — ` +
        `running every file (more tests, never fewer)`,
    );
    return null;
  }
  const decision = decideReuseSkip(list, {
    runContext: executedSourceRunContext(env),
    runnerIdentity: executedSourceRunnerIdentity(),
  });
  if (!decision.applied) {
    log(`[test-pass-reuse] DECLINED: ${decision.reason} — running every file`);
    return null;
  }
  log(
    `[test-pass-reuse] skipping ${decision.skipped} file(s) with a valid pass proof at ` +
      `${list.judgedSha.slice(0, 12)} (root=${process.cwd()}) from ${listPath}`,
  );
  return { list: { ...list, files: normalizeReuseSkipFiles(list.files) }, digest: createHash('sha256').update(body).digest('hex') };
}
