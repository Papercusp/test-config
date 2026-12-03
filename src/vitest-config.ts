// Vitest 4 no longer re-exports a plain `UserConfig` symbol from 'vitest/config' (TS2305) —
// it re-exports vite's own `UserConfig` (augmented in-module with the `test` field) under the
// alias `ViteUserConfig`. Import that under our existing local name so nothing else here changes.
import { configDefaults, defineConfig, type ViteUserConfig as UserConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import type { Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { availableParallelism, tmpdir } from 'node:os';
// Node's native TypeScript config loader requires the real `.ts` runtime
// specifier; neither extensionless nor `.js` resolves here.
import { resolveLaneInclude, type TestLane } from './lane-split.ts';
// EI-20767792192323374: the TMPDIR policy (and the three incidents encoded in it) now lives in its
// own module so the TEST LAUNCHERS can apply it too — which is the only place it can actually
// relocate Vitest's module-cache root. See that file's header for the ordering bug; the call below
// is kept because it still governs every mkdtemp() a test performs at runtime.
import { ensurePapercuspTmpdir } from './tmpdir-guard.ts';
import { configureTestDockerHost } from './test-docker-route.ts';
// gate-file-level-test-reuse-2026-09-27 P-008: per-file pass reuse (PC_TEST_REUSE_SKIP_LIST).
import { escapeGlobLiteral, readAppliedReuseSelection, resolvePartialResumeSkipExclude } from './test-pass-reuse-skip.ts';
import type { RecordedRuntimeEnvironment } from './execution-details.ts';
import { observeViteTransformOptions } from './configuration-snapshot.ts';
import { installAppliedCompilerInputCapture } from './applied-compiler-inputs.ts';
import { createProgressForksPool } from './worker-progress-pool.ts';
import type { PoolRunnerInitializer } from 'vitest/node';
import {
  DURABLE_EVIDENCE_ENV_SETUP,
  EXECUTED_INPUTS_CAPTURE_SETUP,
  FAIL_ON_CONSOLE_SETUP,
  HANDLE_LEAK_SETUP,
  HERMETIC_ENV_SETUP,
  NO_LIVE_PG_SETUP,
  NO_REAL_PG_SETUP,
  TESTING_LIBRARY_TIMEOUT_SETUP,
} from './worker-setup-files.ts';

// 'e2e' (EI-24442044145393058): a live, end-to-end run against a real running system (a
// serving operator, the real database, real git). Its only runtime difference from 'unit' is
// that the unit layer's real-Postgres rail is not armed and files run serially. It exists so
// the recorded layer of a `*.e2e.test.*` run is 'e2e' — the recorder reads this runtime label,
// never the filename — which is what acceptance BAR clauses requiring the e2e layer bind to.
export type TestLayer = 'unit' | 'integration' | 'e2e' | 'browser';

// A `declare module` augmentation does NOT add its target to the program — only a real import
// does. A consumer program that reaches this file only through `vitest/config` (the portal's
// `next build` typecheck, via ADMIN_TEST_RUNS_REPORTER_PATH) never loads 'vitest' itself, so the
// augmentation below failed there with TS2664 "module 'vitest' cannot be found" (WI-10003268).
// Type-only, so it is erased at runtime and the config loader never imports the test runner.
import type {} from 'vitest';

declare module 'vitest' {
  interface ProvidedContext {
    papercuspTestLayer?: TestLayer;
  }
}

export interface DefineVitestConfigOptions {
  layer: TestLayer;
  /** Registered live-host reader; absent on ordinary suites. Reporter brackets execution with it. */
  readRuntimeEnvironment?: () => Promise<RecordedRuntimeEnvironment | null>;
  /** Producer-declared deadline for the reporter's runtime witness reads. */
  runtimeEnvironmentCaptureTimeoutMs?: number;
  setupFiles?: string[];
  globalSetup?: string[];
  include?: string[];
  exclude?: string[];
  /** Disable the default vitest-fail-on-console setup. Default: false. */
  allowConsoleNoise?: boolean;
  /**
   * OPT IN to the pure/stateful lane split (unit layer only). Default: false.
   *
   * Opting in changes NOTHING on its own — it only makes this workspace willing to honour
   * the `PC_TEST_LANE` env var. With the var unset (every ordinary run, and every re-run the
   * green-checkpoint gate performs) the config resolves exactly as it does today: the full
   * suite, isolated. See {@link resolveRequestedLane} for why both conditions are required.
   */
  laneSplit?: boolean;
}

// EI-7787/WI-3199: `.papercusp/**` is the agent scratch/tmp/log/state tree
// (canary reports, worker logs, tmp-* vitest sandboxes, test-data-generator
// fixture droppings, ...), and `_retired/**` is preserved history. Neither is
// package source or a real test suite. A broad default-include vitest run
// (`**/*.test.ts` with no narrower `include`) previously glob-matched stray
// fixture files left under `.papercusp` and archived tests under `_retired`,
// recording false red rows unrelated to the package actually under test.
// Exclude both trees so ANY package's default run is immune.
const baseExclude = ['**/node_modules/**', '**/dist/**', '**/dist-verify/**', '**/.next/**', '**/.papercusp/**', '**/_retired/**'];

const __dirname = dirname(fileURLToPath(import.meta.url));
// The worker setup files (and why each exists) live in worker-setup-files.ts, so the reuse rule's
// main-process closure (main-process-closure.ts) can tell them apart from reporters/globalSetup.
// The monorepo root (libs/test-config/src → up 3 = repo root). Whitelisted in
// Vite's server.fs.allow below so a `vitest run --root <pkg>` invocation can
// still serve this hoisted setup file + other workspace deps. Without it, a
// jsdom/.tsx suite run with --root fails to LOAD with "Cannot find module
// /@fs/.../libs/test-config/src/setup-fail-on-console.ts" — a recurring
// invocation trap that records misleading red rows on the Tests tab even
// though the tests pass when run workspace-locally (2026-06-11).
const MONOREPO_ROOT = resolve(__dirname, '..', '..', '..');

// TMPDIR policy — moved to ./tmpdir-guard.ts (EI-20767792192323374), which carries the full
// rationale: the three incidents that pin the choice of `/tmp/pcv` (EI-5541 sun_path-108 +
// non-git-detection, 2026-06-30 in-repo TMPDIR stranding git-sync, EI-6063 exists≠writable), the
// stray-`/tmp/.git` scrub, and the shared-root clause.
//
// ⚠ THE COMMENT THAT USED TO LIVE HERE WAS FALSE, and it cost a gate-freezing incident. It claimed:
//   "This runs when vitest.config.ts is evaluated, BEFORE the Vitest instance is constructed
//    (which is when the nanoid subdir is first computed)"
// The opposite is true on Vitest 4. `createVitest()` does `new Vitest(...)` as its FIRST statement,
// and Vitest's `_tmpDir = join(tmpdir(), nanoid())` is a CLASS FIELD INITIALIZER evaluated right
// there; `createViteServer()` — which loads THIS file — runs ~12 lines later. So the call below
// CANNOT relocate vitest's module-cache root. That root landed at bare `/tmp/<nanoid>` in every
// workspace until the launchers started setting TMPDIR themselves (see tmpdir-guard.ts).
//
// The call is still correct and still needed: it governs every `mkdtemp()` a TEST performs at
// runtime, which happens long after config evaluation.
export { isWritableDir } from './tmpdir-guard.ts';
ensurePapercuspTmpdir();

// Custom reporter that writes one row per test FILE to harness_shared.test_runs —
// powers the /admin/testing status chips. AUTO-WIRED (through gateOwnedParts below) so
// EVERY workspace using defineVitestConfig or gateParticipationConfig records. Self-contained
// + fail-soft (D-007): a missing DB / cold checkout never changes a test outcome. Opt-out via
// PAPERCUSP_DISABLE_TEST_RUNS_REPORTER=1 (the reporter's own test sets it).
const ADMIN_TEST_RUNS_REPORTER = resolve(__dirname, 'admin-test-runs-reporter.ts');
/** The host repository's "may this run start?" veto — see host-preflight-global-setup.ts. */
export const HOST_PREFLIGHT_GLOBAL_SETUP = resolve(__dirname, 'host-preflight-global-setup.ts');
const TEST_TIMEOUT_HISTORY_GLOBAL_SETUP = resolve(__dirname, 'test-timeout-history-global-setup.ts');
const HISTORICAL_TIMEOUT_RUNNER = resolve(__dirname, 'historical-timeout-runner.ts');

// ── EXECUTED-SOURCE MAP (gate-latency-selection-and-retry-policy-2026-09-06, P-002) ──────
// A second reporter that records, per test FILE, the modules vitest actually executed, into
// harness_shared.test_executed_sources — the observation scripts/lib/related-tests.mjs uses to
// prune hub-fan-out over-selection from the static import closure. Armed ONLY when the runner
// (scripts/affected-tests.mjs) names the workspace via PC_EXECUTED_SOURCE_MAP_WORKSPACE; an
// ordinary `vitest run` records nothing and pays nothing.
//
// ⚠ vitest reports `TestModule.diagnostic().importDurations` only up to
// `experimental.importDurations.limit`, and that limit DEFAULTS TO 0 unless the breakdown is
// printed (vitest 4.1.8: `limit = shouldCollect ? 10 : 0`, coverage chunk). So arming the
// reporter alone yields an EMPTY map every time; the config below raises the limit past any
// real module count in the same decision, and the reporter's own test pins that both halves
// travel together.
export const PC_EXECUTED_SOURCE_MAP_WORKSPACE_ENV = 'PC_EXECUTED_SOURCE_MAP_WORKSPACE';
export const PC_EXECUTED_SOURCE_MAP_OUT_ENV = 'PC_EXECUTED_SOURCE_MAP_OUT';
/**
 * WI-10003603: the runner names a file here and the reporter APPENDS one JSON line per flush
 * saying what the flush did (`written` / `failed` / `timed-out` / `not-persisted` /
 * `nothing-to-record`). The reporter's stderr log is discarded by the gate, so without this
 * channel a write path that fails on every row (WI-10003597) is invisible for hours.
 */
export const PC_EXECUTED_SOURCE_MAP_RESULT_ENV = 'PC_EXECUTED_SOURCE_MAP_RESULT';
/**
 * EI-24542010215430349: arm the reporter and the executed-inputs capture WITHOUT persisting a
 * single row. The green-checkpoint's rescue reruns (load-flake isolation, co-execution and
 * workspace reruns) set it: they must run under the SAME capture the suite ran under, or a red
 * the capture itself causes passes unarmed and is absorbed as a load flake, but a rescue rerun
 * is not a suite run and its passes must never become reusable proofs.
 */
export const PC_EXECUTED_SOURCE_MAP_NO_PERSIST_ENV = 'PC_EXECUTED_SOURCE_MAP_NO_PERSIST';
export const EXECUTED_SOURCE_MAP_IMPORT_LIMIT = 1_000_000;
const EXECUTED_SOURCE_MAP_REPORTER = resolve(__dirname, 'executed-source-map-reporter.ts');
/** Vite's existing module metadata carries the original transform input, including erased TS. */
export const PC_EXECUTED_SOURCE_ORIGINAL_META = 'papercuspExecutedOriginalSource';

export interface ExecutedOriginalSource {
  readonly version: 1;
  readonly id: string;
  readonly sha256: string;
}

// The config loader and reporter can evaluate this module separately. Put the reader on
// their shared Vite environment, rather than relying on module-instance identity. The
// closure retains hashes captured at transform time, never mutable final graph entries.
const ORIGINAL_SOURCE_RECEIPTS = Symbol.for('@papercusp/test-config.original-source-receipts');

export function readExecutedSourceOriginals(environment: object | undefined): readonly ExecutedOriginalSource[] | undefined {
  const read = environment && (environment as Record<symbol, unknown>)[ORIGINAL_SOURCE_RECEIPTS];
  return typeof read === 'function' ? read() : undefined;
}

export function executedSourceOriginalsPlugin(): Plugin {
  const journals = new WeakMap<object, Map<string, readonly string[]>>();
  let resolvedConfig: unknown;
  return {
    name: 'papercusp-executed-source-originals',
    enforce: 'pre',
    configResolved(config) {
      resolvedConfig = config;
      installAppliedCompilerInputCapture(config);
    },
    transform(code, id) {
      // Metadata only: no code/map replacement and no source text retained in memory.
      const sha256 = createHash('sha256').update(code).digest('hex');
      const environment = this.environment;
      if (environment) {
        observeViteTransformOptions(environment, resolvedConfig);
        try {
          let journal = journals.get(environment);
          if (!journal) {
            journal = new Map();
            const entries = journal;
            Object.defineProperty(environment, ORIGINAL_SOURCE_RECEIPTS, {
              value: () => Object.freeze([...entries].flatMap(([id, hashes]) => hashes.map(sha256 =>
                Object.freeze({ version: 1 as const, id, sha256 })))),
            });
            journals.set(environment, journal);
          }
          const hashes = journal.get(id) ?? [];
          // Two distinct versions already make this module ambiguous. Bound retained
          // versions while keeping the first receipt immutable across invalidation.
          if (!hashes.includes(sha256) && hashes.length < 2) journal.set(id, Object.freeze([...hashes, sha256]));
        } catch { /* Optional diagnostics fail closed when the environment cannot retain receipts. */ }
      }
      return { meta: { [PC_EXECUTED_SOURCE_ORIGINAL_META]: {
        version: 1, id, sha256,
      } } };
    },
  };
}

/** The arming decision, PURE over an env — `null` when the runner did not ask for a map. */
export function executedSourceMapArmed(
  env: NodeJS.ProcessEnv = process.env,
): { workspaceName: string; outPath: string | null; resultPath: string | null; noPersist: boolean } | null {
  const workspaceName = env[PC_EXECUTED_SOURCE_MAP_WORKSPACE_ENV]?.trim();
  if (!workspaceName) return null;
  const outPath = env[PC_EXECUTED_SOURCE_MAP_OUT_ENV]?.trim() || null;
  const resultPath = env[PC_EXECUTED_SOURCE_MAP_RESULT_ENV]?.trim() || null;
  const noPersist = /^(1|true|yes)$/i.test(env[PC_EXECUTED_SOURCE_MAP_NO_PERSIST_ENV]?.trim() ?? '');
  return { workspaceName, outPath, resultPath, noPersist };
}

/**
 * The config fragment that makes recording possible: the reporter plus the raised limit,
 * as one value so neither half can be wired without the other.
 */
export function executedSourceMapConfig(env: NodeJS.ProcessEnv = process.env): {
  reporters: string[];
  experimental: { importDurations: { limit: number; print: false } } | undefined;
  setupFiles: string[];
  plugins?: Plugin[];
} {
  const armed = executedSourceMapArmed(env);
  if (!armed) return { reporters: [], experimental: undefined, setupFiles: [] };
  return {
    reporters: [EXECUTED_SOURCE_MAP_REPORTER],
    experimental: { importDurations: { limit: EXECUTED_SOURCE_MAP_IMPORT_LIMIT, print: false } },
    setupFiles: armExecutedInputsCapture(env) ? [EXECUTED_INPUTS_CAPTURE_SETUP] : [],
    ...(armed.outPath ? { plugins: [executedSourceOriginalsPlugin()] } : {}),
  };
}

// P-009 (gate-file-level-test-reuse-2026-09-27): the runtime input capture that makes a recorded
// pass REUSABLE. The worker-side setup writes one inputs record per test file into this
// directory; the reporter reads it. One directory per vitest main process, created at config
// evaluation (before any worker exists) and inherited by every worker through the env. When it
// cannot be created, nothing is captured and every recorded row stays non-reusable.
export const PC_EXECUTED_INPUTS_DIR_ENV = 'PC_EXECUTED_INPUTS_DIR';

/** Ensure the hand-off directory exists and is named in `env`; false when unavailable. */
export function armExecutedInputsCapture(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const existing = env[PC_EXECUTED_INPUTS_DIR_ENV]?.trim();
    const dir = existing || resolve(tmpdir(), `pc-executed-inputs-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    env[PC_EXECUTED_INPUTS_DIR_ENV] = dir;
    return true;
  } catch {
    return false;
  }
}

// ── GATE PARTICIPATION (WI-10003716) ──────────────────────────────────────────────────────
// What a vitest config must carry for the green-checkpoint gate to MEASURE and REUSE it:
//   1. the admin test-runs reporter (the /admin/testing ledger);
//   2. when the runner arms them, the executed-source-map reporter + raised importDurations
//      limit (a per-file pass PROOF) and the executed-inputs capture setup that makes that
//      proof reusable — the capture runs FIRST so every later setup file's reads are attributed;
//   3. on the unit layer, the per-file pass-reuse skip list (PC_TEST_REUSE_SKIP_LIST).
// Before this, only defineVitestConfig wired 2 and 3. Twelve hand-rolled `defineConfig`
// workspaces wired only 1, so they passed the enrollment guard while recording zero proofs and
// never reusing one (measured on round A of gate-file-level-test-reuse-2026-09-27: noReport=26
// of 73 tasks). defineVitestConfig and gateParticipationConfig now both read THIS function, so a
// new gate-owned piece reaches every enrolled config at once instead of drifting.
interface GateOwnedParts {
  runner?: string;
  pool?: PoolRunnerInitializer;
  plugins: Plugin[];
  /** Gate-owned reporters only — never 'default' / 'junit', which each config chooses. */
  reporters: string[];
  /** Setup files that must precede every other setup file. */
  leadingSetupFiles: string[];
  /**
   * globalSetup files that must precede every other globalSetup: the host preflight's refusal has
   * to land before anything else (a testcontainer, a schema clone) starts on the run's behalf.
   */
  leadingGlobalSetup: string[];
  /** Exclude globs for files whose pass proof is still valid at the judged sha. */
  reuseSkipExclude: string[];
  reuseSelection?: string;
  /** Excludes only the source-bound completed files of an explicitly resumed integration run. */
  partialResumeExclude: string[];
  experimental: { importDurations: { limit: number; print: false } } | undefined;
}

function gateOwnedParts(layer: TestLayer, env: NodeJS.ProcessEnv): GateOwnedParts {
  const executedSourceMap = executedSourceMapConfig(env);
  const reuse = layer === 'unit' ? readAppliedReuseSelection(env) : null;
  const coverageRequested = process.argv.some(arg => /^--coverage(?:$|\.(?:enabled|provider)(?:=|$)|=true$)/.test(arg));
  return {
    ...(env.GREEN_CHECKPOINT === '1' && layer !== 'browser'
      ? { runner: HISTORICAL_TIMEOUT_RUNNER, pool: createProgressForksPool() } : {}),
    plugins: [...(executedSourceMap.plugins ?? []),
      ...(coverageRequested && !executedSourceMap.plugins?.some(p => p.name === 'papercusp-executed-source-originals')
        ? [executedSourceOriginalsPlugin()] : [])],
    reporters: [
      ...(env.PAPERCUSP_DISABLE_TEST_RUNS_REPORTER === '1' ? [] : [ADMIN_TEST_RUNS_REPORTER]),
      ...(env.GREEN_CHECKPOINT === '1' && layer !== 'browser' ? [resolve(__dirname, 'worker-progress-pool.ts')] : []),
      ...executedSourceMap.reporters,
    ],
    // The capture patches node:fs, so never in a real browser.
    leadingSetupFiles: layer === 'browser' ? [] : executedSourceMap.setupFiles,
    // Every layer: globalSetup runs in vitest's node main process even for a browser run.
    leadingGlobalSetup: [HOST_PREFLIGHT_GLOBAL_SETUP,
      ...(env.GREEN_CHECKPOINT === '1' && layer !== 'browser' ? [TEST_TIMEOUT_HISTORY_GLOBAL_SETUP] : [])],
    // affected-tests arms the skip channel for unit vitest tasks alone, and the reader re-checks
    // run context + runner identity (a declined list means every file runs).
    reuseSkipExclude: reuse?.list.files.map(escapeGlobLiteral) ?? [],
    ...(reuse && Array.isArray(reuse.list.receipts) ? { reuseSelection: reuse.digest } : {}),
    // This channel is deliberately separate from pass reuse and is only available to integration
    // tasks with the explicit parent-watchdog resume rail armed.
    partialResumeExclude: layer === 'integration' ? resolvePartialResumeSkipExclude(env) : [],
    experimental: executedSourceMap.experimental,
  };
}

export interface GateParticipationOptions {
  /** The workspace's own setup files. The gate's capture setup is placed before them. */
  setupFiles?: string[];
  /** The workspace's own globalSetup files. The host preflight is placed before them. */
  globalSetup?: string[];
  /** The workspace's own exclude globs, merged with vitest's defaults and the reuse skip list. */
  exclude?: string[];
}

export interface GateParticipationFragment {
  runner?: string;
  pool?: PoolRunnerInitializer;
  provide: { papercuspTestLayer: 'unit'; papercuspReuseSelection?: string };
  reporters: string[];
  setupFiles: string[];
  /** The host preflight. Pass the workspace's own globalSetup through `opts.globalSetup`. */
  globalSetup: string[];
  exclude: string[];
  experimental?: { importDurations: { limit: number; print: false } };
}

/**
 * The `test` fragment a hand-rolled UNIT vitest config spreads in to take part in the gate:
 *
 *   export default defineConfig({ test: { ...sharedHostWorkerCap(), ...gateParticipationConfig() } });
 *
 * Pass the workspace's own `setupFiles` / `exclude` through the options instead of setting them
 * beside the spread, or the spread's values are overwritten and the capture / skip list is lost.
 * `exclude` keeps vitest's own defaults, because setting `exclude` at all replaces them.
 * Unit layer only: an integration or browser config should use defineVitestConfig.
 */
export function gateParticipationConfig(
  opts: GateParticipationOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): GateParticipationFragment {
  const gate = gateOwnedParts('unit', env);
  return {
    ...(gate.runner ? { runner: gate.runner } : {}),
    ...(gate.pool ? { pool: gate.pool } : {}),
    provide: { papercuspTestLayer: 'unit', ...(gate.reuseSelection && { papercuspReuseSelection: gate.reuseSelection }) },
    reporters: ['default', ...gate.reporters],
    setupFiles: [...gate.leadingSetupFiles, ...(opts.setupFiles ?? [])],
    globalSetup: [...gate.leadingGlobalSetup, ...(opts.globalSetup ?? [])],
    exclude: [...configDefaults.exclude, ...baseExclude, ...(opts.exclude ?? []), ...gate.reuseSkipExclude],
    ...(gate.experimental ? { experimental: gate.experimental } : {}),
  };
}

export interface GateParticipationServerFragment {
  fs: { allow: string[] };
}

/**
 * The `server` block a hand-rolled config sets beside `gateParticipationConfig()` when Vite
 * resolves a NESTED workspace root for it:
 *
 *   export default defineConfig({ server: gateParticipationServerConfig(), test: { ...gateParticipationConfig() } });
 *
 * The gate's capture setup file lives here, in libs/test-config. Vite's default `server.fs.allow`
 * is the workspace root it finds by walking up from the config (a package.json declaring
 * `workspaces`, or pnpm-workspace.yaml / lerna.json). For a package under a nested root such as
 * libs/generic/papergrid or libs/papercusp, that root excludes libs/test-config. A jsdom file then
 * cannot fetch the setup file through /@fs/ and fails to load (WI-10003808: papergrid/bloom-grid).
 * defineVitestConfig uses this same value, so the two cannot drift, and
 * scripts/check-vitest-config-enrollment.mjs requires it wherever Vite resolves a nested root.
 */
export function gateParticipationServerConfig(): GateParticipationServerFragment {
  return { fs: { allow: [MONOREPO_ROOT] } };
}

// Public path constants, re-exported here (not just from the heavy `index.ts` barrel)
// so a vitest.config.ts that only needs `defineVitestConfig` + these two path strings
// can import from the LIGHTWEIGHT `@papercusp/test-config/vitest-config` subpath and
// never load msw/testcontainers/@nestjs-testing/drizzle at config-resolution time
// (EI-13226: that eager barrel import was the root cause of every vitest run in the
// monorepo — including ones with zero use for msw — printing Node's spurious
// `--localstorage-file` warning, because msw's cookieStore.mjs touches
// `globalThis.localStorage` at MODULE-SCOPE import time; see comment on the barrel
// re-export in index.ts). Kept in sync with index.ts's identically-named exports.
export const ADMIN_TEST_RUNS_REPORTER_PATH = ADMIN_TEST_RUNS_REPORTER;
export const BASELINE_SCHEMA_GLOBAL_SETUP_PATH = resolve(__dirname, 'baseline-schema-global-setup.ts');

// A positional file filter naming an *.integration.test.* / *.browser.test.*
// file. Under the unit layer these are *excluded* (see the exclude globs
// below), so `vitest run path/to/foo.integration.test.ts` matches the unit
// `include` then gets filtered back out — vitest prints the cryptic
// "No test files found" + exits 1, with no hint that the file IS a test that
// just needs the other config. Detect that exact case and fail with the cure.
const LAYERED_TEST_FILE = /\.(integration|browser)\.test\.[cm]?[jt]sx?$/;

function guardLayeredTestPathUnderUnit(): void {
  // argv after the runner script: `vitest run <…filters/flags…>`. A filter is
  // any non-flag token; we only care about ones that name a layered test file.
  const misrouted = process.argv
    .slice(2)
    .filter((a) => !a.startsWith('-') && LAYERED_TEST_FILE.test(a));
  if (misrouted.length === 0) return;
  const layer = misrouted.some((a) => /\.browser\.test\./.test(a)) ? 'browser' : 'integration';
  const config = layer === 'browser' ? 'vitest.browser.config.ts' : 'vitest.integration.config.ts';
  const article = layer === 'integration' ? 'an' : 'a';
  throw new Error(
    `vitest: ${misrouted.join(', ')} is ${article} ${layer} test, which the default (unit) config excludes — ` +
      `running it by path here matches "No test files found".\n` +
      `The owning package's ${layer} config is ${config}; from the repository root (not the owning package cwd), run it through the repository test router:\n` +
      `  npm run test:file -- ${misrouted.join(' ')}\n` +
      `(or \`npm run test:affected:integration\` to let the walker route it).`,
  );
}

// ---------------------------------------------------------------------------
// Recurrence guard for the `.repro.test.ts` deploy-gate footgun (WI-1091 / WI-1053).
//
// A `*.repro.test.ts` reproduces an UNFIXED bug and fails BY DESIGN. Named as a
// plain unit `*.test.ts` it lands in the unit suite the green-checkpoint gates
// on, so those fail-by-design tests red-gated EVERY fleet deploy for ~73h
// (WI-1053). `guardLayeredTestPathUnderUnit` above only catches the REVERSE
// direction (a correctly-named integration test run by path under the unit
// config). The naming contract for the direction that actually bit us: a repro
// test MUST be `*.repro.integration.test.ts` (kept OUT of the deploy gate).
//
// `MISROUTED_REPRO_TEST` matches `.repro.test.<ext>` but NOT the correct
// `.repro.integration.test.<ext>` (which has `.integration.` before `.test.`).
// The operator-core meta-test `repro-test-naming-guard.test.ts` scans the repo
// with `findMisroutedReproTests` and fails loudly if any misrouted repro test
// reappears — turning a silent deploy-gate red into an actionable unit failure.
export const MISROUTED_REPRO_TEST = /\.repro\.test\.[cm]?[jt]sx?$/;

/** Return the subset of `files` that are repro tests misrouted into the unit
 *  layer (`*.repro.test.ts` instead of `*.repro.integration.test.ts`), sorted. */
export function findMisroutedReproTests(files: readonly string[]): string[] {
  return files.filter((f) => MISROUTED_REPRO_TEST.test(f)).sort();
}

/**
 * The shared-host vitest worker cap (WI-4300) — the `{ maxWorkers, minWorkers }`
 * fragment EVERY vitest config on this box must spread into its `test` block, whether
 * or not it goes through {@link defineVitestConfig} (the reporter-only bypass configs
 * spread it directly).
 *
 * Resolution (per pool: forks reads VITEST_MAX_FORKS, threads VITEST_MAX_THREADS):
 *   • env set to a positive number → that cap (the green-checkpoint's 8 / the affected
 *     gate's 32 keep working unchanged);
 *   • env EXPLICITLY '0' → uncapped (the deliberate escape hatch for a dedicated host);
 *   • env absent or garbage → min(32, max(8, cores/4)) — on a shared box, "unset" must
 *     NEVER mean uncapped: vitest's default pool is ≈ host cores − 1 (~127 forks on the
 *     128-core dev box), and with ~59 live agent sessions concurrent suites are routine
 *     (observed: 5 overlapping uncapped runs ≈ 635 runnable tasks, load1 227; this class
 *     melted the box to load 1000–3000 twice the week of 2026-07-06). Per EI-2590, ~127
 *     forks also serialize on the single transform server, so the cap is typically
 *     FASTER even for a solo run.
 *
 * minWorkers is pinned to 1 alongside any cap: the repo ROOT still runs vitest 2.1.9
 * (`npm test`), whose resolveConfig defaults minForks to the HOST CORE COUNT when
 * minWorkers is unset — 128 min vs a smaller max makes Tinypool throw
 * `options.minThreads and options.maxThreads must not conflict` at pool creation, the
 * suite collects ZERO tests, and the green-checkpoint gate goes permanently red.
 * Pinning minWorkers:1 yields a valid 1..cap pool under BOTH v2.1.9 and v4.
 */
export function sharedHostWorkerCap(pool: 'forks' | 'threads' = 'forks'): {
  maxWorkers?: number;
  minWorkers?: number;
} {
  const raw = pool === 'threads' ? process.env.VITEST_MAX_THREADS : process.env.VITEST_MAX_FORKS;
  const hostSaneCap = Math.min(32, Math.max(8, Math.floor(availableParallelism() / 4)));
  const cap =
    raw === undefined || raw.trim() === ''
      ? hostSaneCap // absent ⇒ host-sane default (WI-4300)
      : raw.trim() === '0'
        ? 0 // explicit 0 ⇒ deliberate uncapped escape hatch
        : Number(raw) > 0
          ? Number(raw)
          : hostSaneCap; // garbage ⇒ safe default, never uncapped
  return cap > 0 ? { maxWorkers: cap, minWorkers: 1 } : {};
}

/**
 * Env var naming which lane to run. Honoured ONLY by a workspace that passed
 * `laneSplit: true` — see {@link resolveRequestedLane}.
 */
export const PC_TEST_LANE_ENV = 'PC_TEST_LANE';

/**
 * Default deadline for a unit test under the shared Papercusp Vitest contract.
 * Exported so the repository-root direct-file fallback can use the same value
 * instead of silently falling back to Vitest's 5-second default.
 */
export const DEFAULT_UNIT_TEST_TIMEOUT_MS = 60_000;

/**
 * An `include` entry that matches nothing, used when a lane is legitimately EMPTY.
 *
 * Passing `[]` instead would be a silent catastrophe: vitest treats an empty `include` as
 * "use the default include", i.e. the WHOLE suite — so an empty pure lane would run every
 * stateful file NON-ISOLATED, which is precisely the configuration D-006 measured as
 * unadoptable. A path that cannot exist is the honest encoding of "select nothing".
 */
const EMPTY_LANE_INCLUDE = '__pc-empty-lane__/matches-nothing.test.ts';

// ── FILTER-LIST CHANNEL (plan gate-latency-selection-and-retry-policy-2026-09-06, P-001) ────
// `scripts/affected-tests.mjs --related` used to hand its per-file selection to vitest as
// positional filters. That cannot carry a large selection: `npm run … -- <files>` folds the
// arguments into ONE `sh -c` string, which Linux caps at 128 KiB (MAX_ARG_STRLEN), and a
// 3,849-file operator-core selection is ~180 KB. The selection now arrives as a JSON array of
// workspace-relative test paths in the file named by this env var, and is applied to `include`
// below with the SAME semantics the positional form had: a file runs iff the layer/lane would
// have run it AND it is listed.
//
// Every failure mode here runs MORE tests, never fewer (the related-tests.mjs principle): an
// unreadable list, or an `include` shape this cannot narrow safely, falls back to the wide
// include and says so on stderr. An EMPTY intersection must NOT become `[]` — vitest reads an
// empty include as "the default include", i.e. the whole suite — so it becomes the same
// matches-nothing sentinel the empty lane uses.
export const PC_TEST_FILTER_LIST_ENV = 'PC_TEST_FILTER_LIST';

export type FilterListDecision =
  | { applied: true; include: string[]; selected: number; listed: number }
  | { applied: false; reason: string; include: string[] };

const normalizeRel = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '');

/** The only glob shape the layer includes use; anything else declines narrowing. */
const SUFFIX_GLOB_RE = /^\*\*\/\*(\.[A-Za-z0-9.]+)$/;

/**
 * Narrow `include` to the listed files. PURE — exported so the rule is unit-testable without
 * spawning vitest. `explicitFiles:true` means `include` is already an explicit file list (a
 * lane); otherwise it is the layer's globs.
 */
export function applyFilterList(
  include: string[],
  listed: string[],
  opts: { explicitFiles: boolean },
): FilterListDecision {
  const wanted = new Set(listed.map(normalizeRel));
  if (opts.explicitFiles) {
    const kept = include.filter((f) => wanted.has(normalizeRel(f)));
    return {
      applied: true,
      include: kept.length > 0 ? kept : [EMPTY_LANE_INCLUDE],
      selected: kept.length,
      listed: wanted.size,
    };
  }
  const suffixes: string[] = [];
  for (const glob of include) {
    const m = SUFFIX_GLOB_RE.exec(glob);
    if (!m) {
      return { applied: false, reason: `unsupported include pattern "${glob}"`, include };
    }
    suffixes.push(m[1]);
  }
  const kept = [...wanted].filter((f) => suffixes.some((s) => f.endsWith(s))).sort();
  return {
    applied: true,
    include: kept.length > 0 ? kept : [EMPTY_LANE_INCLUDE],
    selected: kept.length,
    listed: wanted.size,
  };
}

/** Read the env-named list; `null` when the channel is not in use. Throws on a malformed list. */
export function readFilterList(env: NodeJS.ProcessEnv = process.env): { path: string; files: string[] } | null {
  const listPath = env[PC_TEST_FILTER_LIST_ENV]?.trim();
  if (!listPath) return null;
  const parsed: unknown = JSON.parse(readFileSync(listPath, 'utf8'));
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    throw new Error(`${PC_TEST_FILTER_LIST_ENV}=${listPath} must contain a JSON array of test paths.`);
  }
  return { path: listPath, files: parsed };
}

/**
 * Resolve the final `include` for a run: the layer/lane include, narrowed by the filter list
 * when one is present and applicable. Fail-soft toward the WIDE include.
 */
function resolveIncludeWithFilterList(
  baseInclude: string[],
  explicitFiles: boolean,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): string[] {
  let list: { path: string; files: string[] } | null;
  try {
    list = readFilterList();
  } catch (error) {
    log(
      `[filter-list] UNREADABLE (${error instanceof Error ? error.message : String(error)}) — ` +
        `running the wide include instead (more tests, never fewer)`,
    );
    return baseInclude;
  }
  if (!list) return baseInclude;
  const decision = applyFilterList(baseInclude, list.files, { explicitFiles });
  if (!decision.applied) {
    log(`[filter-list] DECLINED: ${decision.reason} — running the wide include instead`);
    return baseInclude;
  }
  log(
    `[filter-list] applied ${decision.selected}/${decision.listed} listed file(s) ` +
      `(${explicitFiles ? 'lane' : 'layer'} include, root=${process.cwd()}) from ${list.path}`,
  );
  return decision.include;
}

/**
 * Which lane (if any) this invocation should run.
 *
 * TWO conditions must BOTH hold — the workspace opted in AND the env var names a lane. That
 * conjunction is the whole safety story for the gate:
 *
 *   • `scripts/affected-tests.mjs` sets the env var for the two lane legs it runs;
 *   • the green-checkpoint's isolation + confirming co-execution re-runs go through
 *     `resolveWorkspaceTestInvocation` → `npm run test --workspace <ws> -- <files>`, which
 *     sets NO lane env — so those re-runs resolve the DEFAULT config and stay ISOLATED
 *     BY CONSTRUCTION, with no change to green-checkpoint.ts.
 *
 * That last point is what makes the split safe to adopt. D-009 established that a polluted
 * pure lane must not be able to reach the confirm path non-isolated (WI-6956 classifies
 * "passes alone, fails co-executed" as a REAL concurrency defect and holds the gate red),
 * and D-011 verified by experiment that a forced-isolate confirm keeps exactly that
 * detection power. Here the confirm pass is isolated because it never opts in, rather than
 * because something remembered to force a flag back on.
 *
 * An UNRECOGNISED value throws rather than falling back: a typo'd lane that silently ran the
 * whole suite twice would be a pure waste that looks like a success.
 */
function resolveRequestedLane(layer: TestLayer, laneSplit: boolean): TestLane | null {
  const raw = process.env[PC_TEST_LANE_ENV]?.trim();
  if (!raw) return null;
  // Not opted in ⇒ the env var is INERT here. Keeps a lane leg's inherited environment from
  // silently re-shaping an unrelated workspace's suite.
  if (!laneSplit) return null;
  if (layer !== 'unit') {
    throw new Error(
      `${PC_TEST_LANE_ENV}=${raw} was set for the '${layer}' layer, but the lane split is a UNIT-layer ` +
        `mechanism (it partitions files by module-registry use). Remove laneSplit from this config.`,
    );
  }
  if (raw !== 'pure' && raw !== 'stateful') {
    throw new Error(`${PC_TEST_LANE_ENV} must be 'pure' or 'stateful' (got '${raw}').`);
  }
  return raw;
}

export function defineVitestConfig(opts: DefineVitestConfigOptions): UserConfig {
  const {
    layer,
    setupFiles = [],
    globalSetup = [],
    include,
    exclude = [],
    allowConsoleNoise = false,
    laneSplit = false,
  } = opts;
  // Turn the silent "No test files found" footgun into an actionable error when
  // an integration/browser test is run by path under the unit config.
  if (layer === 'unit') guardLayeredTestPathUnderUnit();
  // Select before testcontainers discovers/caches its client in globalSetup or
  // a worker. This host's maintained isolated engine avoids root-FS writeback.
  if (layer === 'integration') configureTestDockerHost();
  // EI-6802: on the shared dev box, Docker can leave testcontainers-ryuk
  // containers stuck in Created; subsequent testcontainers sessions then hang
  // before setup reaches user code. Integration helpers use reusable containers
  // and explicit per-test DB/schema cleanup, so default the integration layer to
  // the proven no-Ryuk path while still honoring an explicit caller override.
  if (layer === 'integration' && process.env.TESTCONTAINERS_RYUK_DISABLED == null) {
    process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
  }
  // EI-19311807188719573: the UNIT layer forbids every real Postgres connection.
  // WI-10006585: the INTEGRATION layer allows its testcontainer endpoint but refuses
  // a pool that resolves to the captured live target. Both are ordered FIRST so the
  // rail is armed before any other setup file can touch the db layer.
  const layerSetup = layer === 'unit'
    ? [NO_REAL_PG_SETUP]
    : layer === 'integration'
      ? [NO_LIVE_PG_SETUP]
      : [];
  // HANDLE_LEAK_SETUP sits immediately after layerSetup: NO_REAL_PG_SETUP keeps its
  // documented first position (it arms a rail at module-eval time, before anything
  // can touch the db layer), while the leak detector still brackets every REMAINING
  // setup's beforeAll/afterAll pair from the outside so those pairs cancel to zero
  // instead of reading as leaks (WI-38215).
  //
  // EXCLUDED FROM THE BROWSER LAYER, for two independent reasons: it imports node:fs
  // / node:os / node:path to write its artifact (unavailable in a real browser), and
  // its whole premise — resources surviving in a REUSED NODE WORKER — does not apply
  // to a browser context in the first place.
  const leakSetup = layer === 'browser' ? [] : [HANDLE_LEAK_SETUP];
  // The gate-owned pieces (admin + executed-source-map reporters, the input-capture setup, the
  // reuse skip list), shared with gateParticipationConfig so the two cannot drift (WI-10003716).
  // P-009: the input-capture setup runs FIRST so every later setup file's reads are attributed
  // too; node-only (it patches node:fs), so gateOwnedParts omits it in the browser layer.
  const gate = gateOwnedParts(layer, process.env);
  const inputsCaptureSetup = gate.leadingSetupFiles;
  const gateReporters = gate.reporters.map(reporter =>
    reporter === ADMIN_TEST_RUNS_REPORTER && opts.readRuntimeEnvironment
      ? [reporter, {
          readRuntimeEnvironment: opts.readRuntimeEnvironment,
          ...(opts.runtimeEnvironmentCaptureTimeoutMs === undefined
            ? {} : { runtimeEnvironmentCaptureTimeoutMs: opts.runtimeEnvironmentCaptureTimeoutMs }),
        }] as [string, Record<string, unknown>]
      : reporter);
  const finalSetup = allowConsoleNoise
    ? [...inputsCaptureSetup, ...layerSetup, ...leakSetup, HERMETIC_ENV_SETUP, DURABLE_EVIDENCE_ENV_SETUP,
        TESTING_LIBRARY_TIMEOUT_SETUP, ...setupFiles]
    : [
        ...inputsCaptureSetup,
        ...layerSetup,
        ...leakSetup,
        HERMETIC_ENV_SETUP,
        DURABLE_EVIDENCE_ENV_SETUP,
        FAIL_ON_CONSOLE_SETUP,
        TESTING_LIBRARY_TIMEOUT_SETUP,
        ...setupFiles,
      ];

  const layerInclude =
    include ??
    (layer === 'integration'
      ? ['**/*.integration.test.ts', '**/*.integration.test.tsx']
      : layer === 'browser'
      ? ['**/*.browser.test.ts', '**/*.browser.test.tsx']
      : layer === 'e2e'
      ? ['**/*.e2e.test.ts', '**/*.e2e.test.tsx']
      : ['**/*.test.ts', '**/*.test.tsx']);

  // ── PURE/STATEFUL LANE SPLIT (plan gate-suite-speedup-2026-08-12) ──────────────────────
  // The pure lane drops `isolate`, letting files SHARE a fork's module registry instead of
  // cold-transpiling the operator-core graph once per file (D-004/D-013: -83% accumulated
  // import). Global isolate:false is NOT adoptable (D-006) — only the files that never touch
  // the module registry are eligible, and that membership is decided per file in lane-split.ts.
  const lane = resolveRequestedLane(layer, laneSplit);
  let laneInclude: string[] | null = null;
  if (lane) {
    if (include) {
      // A caller-supplied include and a content-derived lane list are two different answers to
      // "which files run". Refuse rather than silently letting one win.
      throw new Error(
        `laneSplit cannot be combined with an explicit \`include\` — the lane list is derived from ` +
          `file CONTENTS and would silently override it.`,
      );
    }
    // The scan is rooted at the process cwd; `npm run test --workspace <ws>` runs there.
    const selection = resolveLaneInclude(process.cwd(), lane);
    if (selection.total === 0) {
      // FATAL, deliberately. The workspace test script carries --passWithNoTests, so a wrong
      // root would exit 0 and read as a green run of a suite that never executed — the exact
      // silent-zero that invalidated this plan's v1 measurement harness (D-012).
      throw new Error(
        `${PC_TEST_LANE_ENV}=${lane} found ZERO unit test files under ${process.cwd()}. ` +
          `Refusing to run: --passWithNoTests would turn that into a false green.`,
      );
    }
    laneInclude = selection.include;
    process.stderr.write(
      `[lane-split] lane=${lane} files=${laneInclude?.length ?? 0}/${selection.total} ` +
        `isolate=${lane === 'pure' ? 'false' : 'true'} root=${process.cwd()}\n`,
    );
  }

  return defineConfig({
    // Test exclusion does not constrain vite-tsconfig-paths' independent
    // workspace crawl. Apply the same artifact boundaries there so temporary
    // and archived checkouts cannot add resolvers or delay every focused run.
    plugins: [tsconfigPaths({ ignoreConfigErrors: true,
      skip: dir => ['.papercusp', '_retired', 'dist', 'dist-verify', '.next'].includes(dir),
    }), ...gate.plugins],
    // Use a project-local Vite cache dir instead of os.tmpdir() (which is
    // TMPDIR=/tmp/claude on this dev box — a read-only path that doesn't
    // exist, causing every vitest run to ENOENT on the ssr/ sub-directory
    // before any test file can load). A local path is also faster (same FS)
    // and survives TMPDIR being absent or readonly.
    cacheDir: '.vitest-tmp',
    // fs.allow only WIDENS what the transform server may read — adding the
    // monorepo root never breaks a workspace-local run, it just makes a
    // `--root <pkg>` invocation able to serve the hoisted setup file + deps
    // instead of dying on a /@fs/ allow-list miss (see MONOREPO_ROOT above). Shared with
    // hand-rolled configs through gateParticipationServerConfig() (WI-10003808).
    server: gateParticipationServerConfig(),
    test: {
      ...(gate.runner ? { runner: gate.runner } : {}),
      // The reporter reads the executing project's config, including when CLI
      // reporter overrides are used. This is runtime evidence, not a caller label.
      provide: { papercuspTestLayer: layer, ...(gate.reuseSelection && { papercuspReuseSelection: gate.reuseSelection }) },
      // A lane run enumerates its files EXPLICITLY (content-derived membership); everything
      // else keeps the layer's globs, byte-for-byte as before. P-001: either form is then
      // narrowed by the PC_TEST_FILTER_LIST selection when the runner provides one.
      include: resolveIncludeWithFilterList(
        lane ? (laneInclude ?? [EMPTY_LANE_INCLUDE]) : layerInclude,
        lane != null,
      ),
      // TOP-LEVEL `isolate` — `poolOptions.forks.isolate` was REMOVED in vitest 4 and is
      // ignored SILENTLY (D-029), which would make the split look like it does nothing.
      // Spread conditionally so a non-lane run's config is untouched, not merely undefined.
      ...(lane === 'pure' ? { isolate: false } : {}),
      exclude: [
        ...baseExclude,
        ...exclude,
        ...(layer === 'unit'
          ? ['**/*.integration.test.*', '**/*.browser.test.*']
          : []),
        // P-008: files whose clean-run pass proof is still valid at the judged sha (unit layer
        // only — see gateOwnedParts).
        ...gate.reuseSkipExclude,
        ...gate.partialResumeExclude,
      ],
      // Use process-forked workers (vitest's own default), NOT worker_threads,
      // for the unit + integration layers. The `threads` pool core-dumps
      // (SIGABRT / "Aborted (core dumped)", exit 134) non-deterministically
      // under Node ≥25 on this libuv/io_uring kernel — worker_threads share a
      // libuv loop that aborts mid-run. `forks` runs each file in its own child
      // process and is stable across Node versions, so the suite no longer
      // depends on which Node the runner's PATH happens to resolve. Browser
      // mode keeps its own pool semantics. See
      // docs/plans/test-affected-coredump-investigation-2026-06-01.md.
      pool: gate.pool ?? (layer === 'browser' ? 'threads' : 'forks'),
      // Integration tests share real PG schemas (e.g. harness_shared) — running
      // files in parallel races their `DROP SCHEMA CASCADE` teardown. Serialise.
      // e2e files drive one shared live system (serving operator + real DB), so they serialise too.
      fileParallelism: layer === 'integration' || layer === 'e2e' ? false : undefined,
      // EI-2590 + WI-4300: the shared-host worker cap — env wins (the checkpoint's 8
      // / the affected gate's 32), explicit '0' = uncapped escape hatch, ABSENT ⇒ a
      // host-sane default (unset must never mean ~127 forks on the shared box). Full
      // history + semantics on {@link sharedHostWorkerCap} above.
      ...sharedHostWorkerCap(layer === 'browser' ? 'threads' : 'forks'),
      // Unit timeout is 20s, not the vitest 5s default. Many unit tests
      // `vi.resetModules()` + `await import('@/lib/...')` per test, which
      // cold-imports the heavy operator module graph through the vite
      // transform pipeline. With `pool: 'forks'` and no shared transform
      // cache across forks, that first import legitimately costs several
      // seconds — and on the shared dev box (≥6 concurrent agents + dev
      // servers saturating CPU) it routinely exceeded 5s, producing
      // "Test timed out in 5000ms" on ~38 operator files that pass in
      // isolation. 20s gave cold-import headroom — until 2026-06-07, when
      // the green-checkpoint went red twice purely on 20_000ms timeouts
      // (61 tests across 50 files, ALL ~20s, ALL passing in isolation) with
      // the box at load ~135 (full fleet + Hetzner e2e churn). Same failure
      // mode, next rung: 60s unit / 90s integration. A genuine hang still
      // fails, just slower; the GATE must measure correctness, not box
      // weather. Assertions are unchanged — runner robustness, not test
      // weakening.
      //
      // 2026-06-22: SAME failure mode recurred — the green-checkpoint went red on
      // ~9 operator-core files (create-*, hive/guard, coord-program-workflow.smoke,
      // endpoint routes, generate-blueprint) ALL timing out at 60s, ALL passing in
      // 3-5s in isolation. Root cause: those tests do `await import()` of the
      // heaviest operator-core graphs (transpiled from SRC, no build), and under the
      // gate's 8 concurrent vitest forks the shared transform serializes — a single
      // cold heavy import measured 74-97s (coord-program-workflow's bare import = 80s)
      // even with the box only ~15% loaded. Rather than bump the global unit timeout
      // (dev wants fast-failing hangs), the unit timeout is env-overridable: the
      // green-checkpoint sets VITEST_UNIT_TIMEOUT_MS=180000 (buildGreenCheckpointEnv),
      // everything else keeps 60s. A genuine hang still fails (just slower) ONLY in
      // the gate; correctness over box weather, as before.
      testTimeout:
        layer === 'unit'
          ? Number(process.env.VITEST_UNIT_TIMEOUT_MS) || DEFAULT_UNIT_TEST_TIMEOUT_MS
          : layer === 'integration'
            ? 90_000
            : 120_000,
      // WI-1544 (2026-07-02): ignore ONE benign infra race, nothing else. Under a
      // full parallel run (~2.4k files, forks pool) a worker whose tests ALL passed
      // can emit a final console line while its rpc channel is closing; vitest
      // surfaces that as an unhandled `EnvironmentTeardownError: Closing rpc while
      // "onUserConsoleLog" was pending` attributed to whichever file the worker ran,
      // and the whole run exits 1 with 25k tests green. Not reproducible in
      // isolation (load-dependent), carries no assertion signal — a lost console
      // line at worst. Every other unhandled error still fails the run.
      onUnhandledError: (error) => {
        if (
          error?.name === 'EnvironmentTeardownError' &&
          /Closing rpc while "onUserConsoleLog" was pending/.test(String(error?.message))
        ) {
          return false; // the one benign race above — swallow it, nothing else.
        }
        // EI-10766: every OTHER unhandled error still FAILS the run (return undefined below),
        // but vitest attributes it to whichever test the worker was running — a test whose
        // assertions all passed — so the reader hunts the bug in the wrong place. The WI-4499
        // EPIPE cost ~a day exactly this way. Make the class loud AT THE POINT OF FAILURE.
        // Purely additive: does not change the verdict, only prints a signpost. See fact
        // a-failure-that-fails-no-assertion-2026-07-12.
        const diagnostics: string[] = [];
        const seen = new Set<unknown>();
        let cause: unknown = error;
        for (let depth = 0; cause != null && depth < 6; depth++) {
          if (seen.has(cause)) { diagnostics.push('   cause=[cycle]\n'); break; }
          seen.add(cause);
          const detail = cause as Error & { code?: string; cause?: unknown };
          diagnostics.push(
            `   ${depth ? `cause[${depth}] ` : ''}name=${detail?.name ?? '(unknown)'} code=${detail?.code ?? '(none)'}\n` +
            `   message=${String(detail?.message ?? cause).slice(0, 600)}\n` +
            (typeof detail?.stack === 'string'
              ? `   stack=${detail.stack.split('\n').slice(0, 5).join('\n').slice(0, 1200)}\n` : ''),
          );
          cause = detail?.cause;
        }
        if (cause != null && diagnostics.length === 6) diagnostics.push('   cause=[depth limit]\n');
        const workerStartup = /\[vitest-pool\].*(Failed to start|Timeout starting)/.test(String(error?.message));
        // eslint-disable-next-line no-console
        console.error(
          '\n⚠⚠ UNHANDLED ERROR failed this test file — NOT an assertion.\n' +
            diagnostics.join('') +
            (workerStartup
              ? '   Worker startup failed before test collection; no assertion result was produced.\n' +
                '   Diagnose the inner cause and inherited Node preloads/IPC before retrying the test.\n'
              : '   Every `expect` in this file may have PASSED. Look for an unhandled async/stream\n' +
                '   error (EPIPE/ECONNRESET/unhandledRejection/child stdin), not a bad assertion.\n') +
            '   (test-config onUnhandledError · fact a-failure-that-fails-no-assertion-2026-07-12)\n',
        );
        return undefined; // still fail the run — diagnosability, not suppression.
      },
      // EI-21863578695350444 (2026-08-30): `createOrgTestDb`/`getOrBuildTemplate`
      // (~230 *.integration.test.ts consumers) cache a fully-migrated schema in a
      // Postgres TEMPLATE db keyed by the migration-set content hash, so most
      // beforeAll calls just CLONE it (measured: device-store's 9-test suite,
      // clone path, 23.4s total). But that template is invalidated by EVERY new
      // migration (877 files today, growing continuously on this tree), and
      // exactly one process per fleet must then pay the FULL cold rebuild — ~877
      // sequential DDL round-trips against the ONE Postgres container `.withReuse()`d
      // by every concurrent vitest fork fleet-wide (WI-4133: "~30+ fleet agents at
      // once"; the SAME contention class WI-4133's max_connections=500 and
      // WI-5254/5256's widened recovery-mode retry already address for other
      // symptoms). That builder's cost is genuinely load-dependent and can exceed
      // even a generous fixed hookTimeout during a busy window — not a hang, not a
      // bug in the fixture. Same pattern as testTimeout's VITEST_UNIT_TIMEOUT_MS
      // above: keep dev/CI fast-failing by default, let the gate ask for more
      // headroom via env instead of everyone guessing a bigger constant.
      hookTimeout:
        layer === 'integration'
          ? Number(process.env.VITEST_INTEGRATION_HOOK_TIMEOUT_MS) || 90_000
          : 60_000,
      setupFiles: finalSetup,
      globalSetup: [...gate.leadingGlobalSetup, ...globalSetup],
      reporters: process.env.CI
        ? [['default', { summary: false }], ['junit', { outputFile: './junit.xml' }], ...gateReporters]
        : ['default', ...gateReporters],
      // P-002: present ONLY when the executed-source-map reporter is armed (see
      // executedSourceMapConfig); an unarmed run keeps vitest's own default.
      ...(gate.experimental ? { experimental: gate.experimental } : {}),
      // Per testing-spec §1.9: integration retry=0 (deterministic via testcontainers
      // per worker); unit retry=0; E2E (Playwright config) handles its own retries.
      retry: 0,
      // Coverage is TRACKED, not gated (testing-spec §1.13) — no thresholds here.
      // The checkpoint's affected-test producer passes --coverage automatically
      // for supported Vitest tasks (P016/D017); local runs opt in. Verified
      // 2026-09-02 (P-007, design-to-code-coverage-seam-2026-09-02) by running
      // `npx vitest run --coverage src/mock-sql.test.ts` in this workspace,
      // which wrote ./coverage/{coverage-final.json,lcov.info,index.html}.
      //
      // WHERE THE REPORT LANDS, and who asks for it (P-009, decision D-028 —
      // both halves pinned by lib/doc-claims/coverage-wiring.test.ts):
      //   • `scripts/affected-tests.mjs --coverage` forwards the flag to every
      //     task whose script invokes vitest DIRECTLY (a composite script and a
      //     repo-wide lint guard are excluded, and the run prints a
      //     COVERAGE_PASSTHROUGH line naming what it skipped).
      //   • each instrumented workspace writes ./coverage/lcov.info, per
      //     `reportsDirectory` below — relative to the VITEST ROOT, so the `SF:`
      //     paths are workspace-relative and collide across workspaces until
      //     re-anchored.
      //   • `npm run coverage:merge` (scripts/merge-coverage.ts) re-anchors and
      //     merges them into one repo-root-relative coverage/lcov.info.
      //   • `npm run gate:patch-coverage` (scripts/patch-coverage.ts) judges the
      //     lines the current diff ADDS against that report.
      // The same provider retains bounded per-test execution observations under
      // a separate gate scope; missing/unsupported source receipts remain unknown.
      // ⚠ Do NOT re-add a CI coverage-upload step without a producer in the same
      // change — that arrangement (each end documenting the other, nothing in the
      // middle) is the exact trap coverage-wiring.test.ts was written to catch.
      coverage: {
        // V8 collection/remapping/reports, plus bounded per-test-file observations.
        provider: 'custom',
        customProviderModule: resolve(__dirname, 'test-coverage-provider.ts'),
        reporter: ['text-summary', 'json', 'html', 'lcov'],
        reportsDirectory: './coverage',
        // `include` — WI-2142887. By DEFAULT v8 reports only the files a run actually
        // loaded, so a source file that no test imports gets NO lcov record at all,
        // and `scripts/patch-coverage.ts` must then answer `undetermined` (exit 2)
        // for it: resolving a missing record to 100% is the vacuous pass D-028 exists
        // to prevent, and resolving it to 0% would be a false RED for a file nothing
        // instruments. That is the honest answer to a question the report cannot
        // answer — but it is not a useful gate verdict, and it fires on exactly the
        // files a coverage gate most wants to judge. An explicit `include` retires the
        // question instead of answering it: every MATCHING file is instrumented, not
        // just the loaded ones, so a changed file with no test is reported at 0 hits
        // and the gate FAILS it honestly.
        //
        // ⛔ Do NOT "restore" a `coverage.all: true` beside this. `all` was REMOVED in
        // Vitest 4 (this repo is on 4.1.8) — `include` absorbed its job, per the
        // option's own doc comment: "List of files included in coverage as glob
        // patterns. By default only files covered by tests are included." Setting
        // `all` here is not merely redundant, it is an unknown key: it type-errors
        // (TS2769) and does nothing at runtime. It was written that way in the first
        // draft of this change and the identical 263-file result with and without it
        // is what proved `include` alone carries the behaviour.
        //
        // MEASURED 2026-09-03 on apps/operator-vite (a real product workspace, 187
        // tests / 263 source files), complete runs each side, same 7054 covered lines:
        //   no include → 175/263 files in lcov ⇒ 36.9% of the population UNJUDGEABLE
        //   include    → 263/263 files in lcov ⇒  0.0%  (all 97 converted, 0 junk swept)
        // Corroborates the 33.3% P-012 measured on libs/test-config; product code came
        // out slightly worse, so the ~1/3 figure is not a test-helper-lib artifact.
        //
        // ⚠ THE RUNTIME COST IS UNMEASURED — deliberately not quoted here. Four runs of
        // this same suite came in at 1m24.7s and 2m19.2s for the UNCHANGED baseline and
        // 1m48.5s / 1m58.5s with the include. The baseline moved more between two
        // identical runs (+64%) than the include moved from it, so on a box this heavily
        // shared the difference is not separable from load at n=1 — the tempting "+28%"
        // is noise, not a measurement. A real number needs repeated interleaved runs.
        // packages/operator-core is ~21x the files and infeasible to measure at all
        // (5354 test files), so its instrumented cost is likewise unknown.
        // What IS certain is the blast radius: this stays inert unless someone passes
        // `--coverage`, and no scheduled job does, so ordinary `test:affected` pays
        // nothing for any of it.
        //
        // One uniform rule, not a per-workspace source-root list: layouts genuinely
        // vary (`src/` in most, `lib/` in operator-core, `app/` in apps/operator,
        // `packages/`+`libs/`+`plugins/` in libs/papercusp) and a hand-maintained
        // registry of those roots is exactly the code-describing metadata that drifts.
        // Measured tree-wide, this include plus the excludes below sweeps in 0
        // unintended files in operator-core, operator-vite and libs/papercusp.
        include: ['**/*.{ts,tsx}'],
        exclude: [
          ...baseExclude,
          '**/*.test.*',
          '**/*.spec.*',
          '**/*.bench.*',
          '**/*.config.*',
          '**/*.d.ts',
          '**/test/**',
          '**/e2e/**',
          '**/__tests__/**',
          '**/__mocks__/**',
          // Build/tooling/story/example code — not product code. `all: true` is what
          // makes these visible at all (without it they were simply never loaded), so
          // they are excluded in the same change that introduces it: 78 files
          // tree-wide, 56 of them in apps/operator. This is what keeps `all: true`
          // from depressing the number with things nobody intends to test — the
          // specific cost WI-2142887 named as the reason to measure before changing.
          '**/bin/**',
          '**/scripts/**',
          '**/.storybook/**',
          '**/examples/**',
          '**/vitest-shims/**',
        ],
      },
    },
  });
}
