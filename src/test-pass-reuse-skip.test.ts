import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtimeProof from './runtime-proof.ts';

import {
  PARTIAL_SKIP_LIST_SCHEMA,
  PC_TEST_PARTIAL_SKIP_LIST_ENV,
  PC_TEST_REUSE_SKIP_LIST_ENV,
  REUSE_SKIP_LIST_SCHEMA,
  escapeGlobLiteral,
  executedSourceRunContext,
  executedSourceRunnerIdentity,
  normalizeReuseSkipFiles,
  projectReuseReceipts,
  readAppliedReuseSelection,
  resolveReuseSkipExclude,
  resolveReuseSkipFiles,
  resolvePartialResumeSkipExclude,
} from './test-pass-reuse-skip';

// gate-file-level-test-reuse-2026-09-27 P-008: the vitest side of per-file pass reuse. Every
// failure mode must run MORE tests (return no exclude entries), never fewer.

const dirs: string[] = [];
it.each(['absent', 'legacy'])('loads with %s host runtime-proof support and runs every file without proof', (support) => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-proof-api-'));
  dirs.push(root);
  const sourceDir = join(root, 'libs/test-config/src');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(join(root, 'scripts/lib'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  if (support === 'legacy') writeFileSync(join(root, 'scripts/lib/runtime-compatibility.mjs'), 'export function measureRuntime() {}\n');
  // Preserve the package's real self-reference exports and local dependency
  // closure while varying only the host's runtime-proof API.
  cpSync(new URL('../package.json', import.meta.url), join(root, 'libs/test-config/package.json'));
  cpSync(new URL('./', import.meta.url), sourceDir, { recursive: true });
  symlinkSync(new URL('../../../node_modules/', import.meta.url), join(root, 'node_modules'), 'dir');
  writeFileSync(join(sourceDir, 'admin-test-runs-reporter.ts'), 'export function inferWorkspaceRoot() { return "/unused"; }\n');
  const consumer = join(sourceDir, 'test-pass-reuse-skip.ts');
  const list = join(root, 'skip.json');
  writeFileSync(list, JSON.stringify({ schema: REUSE_SKIP_LIST_SCHEMA, files: ['a.test.ts'],
    runContext: 'clean-local', runnerIdentity: 'old-runtime', judgedSha: 'a'.repeat(40) }));
  const output = execFileSync(process.execPath, ['--input-type=module', '-e',
    'const m=await import(process.argv[1]); if(m.executedSourceRunnerIdentity()!==null)throw Error("invented identity");' +
    'if(m.resolveReuseSkipFiles({PC_TEST_REUSE_SKIP_LIST:process.argv[2]},()=>{}).length)throw Error("unproven skip");' +
    'process.stdout.write("legacy-runtime-proof:ran-fresh")',
    consumer, list], { env: { ...process.env }, encoding: 'utf8', timeout: 20_000 });
  expect(output).toContain('legacy-runtime-proof:ran-fresh');
}, 30_000);

it('loads the reuse config in native Node ESM without a bundler supplying missing import extensions', () => {
  const output = execFileSync(process.execPath, [
    '--input-type=module', '-e',
    'await import(process.argv[1]); process.stdout.write("native-config-loaded")',
    new URL('./test-pass-reuse-skip.ts', import.meta.url).href,
  ], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, NODE_OPTIONS: '' } });
  expect(output).toContain('native-config-loaded');
}, 30_000);

beforeEach(() => {
  vi.spyOn(runtimeProof, 'captureCurrentRuntimeProofIdentity').mockReturnValue({
    name: 'node', version: '25.9.0', executable: '/pinned/node',
    binarySha256: 'a'.repeat(64), platform: 'linux', arch: 'x64',
    nativeDependencyGeneration: 'b'.repeat(64), lockfileSha256: 'c'.repeat(64),
    configurationSha256: 'd'.repeat(64),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function listFile(body: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'reuse-skip-reader-'));
  dirs.push(d);
  const p = join(d, 'list.json');
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
}

const here = () => ({
  schema: REUSE_SKIP_LIST_SCHEMA,
  runContext: executedSourceRunContext({}),
  runnerIdentity: executedSourceRunnerIdentity(),
  judgedSha: 'c58655490ce1a3be',
});

describe('resolveReuseSkipExclude', () => {
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  afterEach(() => logs.splice(0));

  it('binds only unique original passes to literal file exclusions of the applied manifest and project', () => {
    const origin = { recordedSha: 'a'.repeat(40), recordedAtMs: 12345, runGroupId: 'original' };
    const files = ['a.test.ts', 'b.test.ts', '[c].test.ts', 'd.test.ts'];
    const passes = files.map(file => ({ ...origin, testFile: 'packages/p/' + file }));
    const env = { [PC_TEST_REUSE_SKIP_LIST_ENV]: listFile({ ...here(), files,
      receipts: [...passes, passes[0], { ...origin, testFile: 'packages/other/b.test.ts' }] }) };
    const applied = readAppliedReuseSelection(env, log)!;
    const project = { root: '/repo/packages/p', exclude: resolveReuseSkipExclude(env, log).filter(f => f !== 'b.test.ts'),
      provide: { papercuspTestLayer: 'unit', papercuspReuseSelection: applied.digest } };
    expect(projectReuseReceipts(applied, '/repo', project)).toEqual([passes[2], passes[3]]);
    expect(projectReuseReceipts(applied, '/repo', { ...project, root: '/repo-elsewhere' })).toEqual([]);
    expect(projectReuseReceipts(applied, '/repo', { ...project, provide: {} })).toEqual([]);
    const changed = readAppliedReuseSelection({ [PC_TEST_REUSE_SKIP_LIST_ENV]: listFile({
      ...here(), files, receipts: passes.map(p => ({ ...p, runGroupId: 'replacement' })),
    }) }, log)!;
    expect(projectReuseReceipts(changed, '/repo', project)).toEqual([]);
  });

  it('is inert when the channel is not in use', () => {
    expect(resolveReuseSkipExclude({}, log)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('runs fresh for an unknown generation even when both sides are unidentified', () => {
    vi.mocked(runtimeProof.captureCurrentRuntimeProofIdentity).mockReturnValue(null);
    const path = listFile({ ...here(), files: ['lib/a.test.ts'] });
    expect(resolveReuseSkipFiles({ [PC_TEST_REUSE_SKIP_LIST_ENV]: path }, log)).toEqual([]);
  });

  it('refuses a Node pass when the actual interpreter is Bun with a Node-compatible version', () => {
    const path = listFile({ ...here(), files: ['lib/a.test.ts'] });
    const node = runtimeProof.captureCurrentRuntimeProofIdentity({ root: '/' })!;
    vi.mocked(runtimeProof.captureCurrentRuntimeProofIdentity).mockReturnValue({ ...node, name: 'bun' });
    expect(resolveReuseSkipFiles({ [PC_TEST_REUSE_SKIP_LIST_ENV]: path }, log)).toEqual([]);
    expect(logs[0]).toContain('DECLINED');
  });

  it('excludes the listed files, escaped, when context and identity match', () => {
    const env = { [PC_TEST_REUSE_SKIP_LIST_ENV]: listFile({ ...here(), files: ['lib/b.test.ts', 'app/(g)/[id].test.ts'] }) };
    expect(resolveReuseSkipExclude(env, log)).toEqual(['app/\\(g\\)/\\[id\\].test.ts', 'lib/b.test.ts']);
    expect(logs[0]).toMatch(/\[test-pass-reuse\] skipping 2 file\(s\)/);
  });

  it('runs every file for an unreadable, malformed, foreign-context or foreign-runner list', () => {
    const cases = [
      join(tmpdir(), 'definitely-missing-reuse-skip-list.json'),
      listFile('not json'),
      listFile({ ...here(), schema: 99, files: ['a.test.ts'] }),
      listFile({ ...here(), runContext: 'green-checkpoint', files: ['a.test.ts'] }),
      listFile({ ...here(), runnerIdentity: 'v0.0.0 plan9 mips', files: ['a.test.ts'] }),
      listFile({ ...here(), runnerIdentity: `proof-v2 ${process.version} ${process.platform} ${process.arch}`,
        files: ['a.test.ts'] }),
    ];
    for (const p of cases) {
      // runContext for an env WITHOUT GREEN_CHECKPOINT is clean-local, so a green-checkpoint list is foreign.
      expect(resolveReuseSkipExclude({ [PC_TEST_REUSE_SKIP_LIST_ENV]: p }, log)).toEqual([]);
    }
    expect(logs.filter((l) => /UNREADABLE|DECLINED/.test(l))).toHaveLength(cases.length);
  });

  // gate-test-reuse-yield-2026-10-01 P-006 (D-005): the pure-lane runner sizes its shards from
  // resolveReuseSkipFiles, so it must make EXACTLY the decision the exclude entries are built from.
  it('resolveReuseSkipFiles returns the literal files behind the exclude entries, and [] whenever exclude is []', () => {
    const env = {
      [PC_TEST_REUSE_SKIP_LIST_ENV]: listFile({ ...here(), files: ['./lib/b.test.ts', 'app/(g)/[id].test.ts', 'lib/b.test.ts'] }),
    };
    const files = resolveReuseSkipFiles(env, log);
    expect(files).toEqual(['app/(g)/[id].test.ts', 'lib/b.test.ts']);
    expect(files.map(escapeGlobLiteral)).toEqual(resolveReuseSkipExclude(env, log));
    expect(normalizeReuseSkipFiles(['b', './a', 'a\\x'])).toEqual(['a', 'a/x', 'b']);

    const declined = { [PC_TEST_REUSE_SKIP_LIST_ENV]: listFile({ ...here(), runnerIdentity: 'v0.0.0 plan9 mips', files: ['a.test.ts'] }) };
    expect(resolveReuseSkipFiles(declined, log)).toEqual([]);
    expect(resolveReuseSkipFiles({}, log)).toEqual([]);
  });

  it('escapes every glob metacharacter and nothing else', () => {
    expect(escapeGlobLiteral('a/b-c_d.e.test.ts')).toBe('a/b-c_d.e.test.ts');
    expect(escapeGlobLiteral('x*?[]{}()!+@\\y')).toBe('x\\*\\?\\[\\]\\{\\}\\(\\)\\!\\+\\@\\\\y');
  });

  it('stamps the run context from GREEN_CHECKPOINT', () => {
    expect(executedSourceRunContext({ GREEN_CHECKPOINT: '1' })).toBe('green-checkpoint');
    expect(executedSourceRunContext({})).toBe('clean-local');
  });

  // P-011 (gate-file-level-test-reuse-2026-09-27): a pass proof recorded by the gate's narrowed
  // selective phase must be reusable by its full phase, so the run context may depend ONLY on
  // GREEN_CHECKPOINT. Folding a phase-specific value (the related filter list, the skip list, the
  // run or proof group) into it would silently turn every same-sha proof into otherContext.
  it('stamps one run context for every phase of a gate run', () => {
    const full = { GREEN_CHECKPOINT: '1', PAPERCUSP_TEST_RUN_GROUP: 'gate-run-1' };
    const selective = {
      ...full,
      PC_TEST_FILTER_LIST: '/tmp/related-files.txt',
      PC_TEST_REUSE_SKIP_LIST: '/tmp/reuse-skip.json',
      AFFECTED_TASK_VERDICT_PROOF_GROUP: 'frozen-repair-1',
    };
    expect(executedSourceRunContext(selective)).toBe(executedSourceRunContext(full));
    expect(executedSourceRunContext({ ...full, PAPERCUSP_TEST_RUN_GROUP: 'gate-run-2' })).toBe('green-checkpoint');
  });
});

describe('resolvePartialResumeSkipExclude', () => {
  it('is inert unless the explicit partial-resume rail is armed', () => {
    const path = listFile({ schema: PARTIAL_SKIP_LIST_SCHEMA, taskKey: 'integration', sourceCommit: 'a', sourceDigest: 'b', files: ['lib/a.test.ts'] });
    expect(resolvePartialResumeSkipExclude({ [PC_TEST_PARTIAL_SKIP_LIST_ENV]: path })).toEqual([]);
  });

  it('escapes only the source-bound partial skip list and fails open on malformed input', () => {
    const path = listFile({ schema: PARTIAL_SKIP_LIST_SCHEMA, taskKey: 'integration', sourceCommit: 'a', sourceDigest: 'b',
      runnerIdentity: executedSourceRunnerIdentity(), files: ['lib/(a).integration.test.ts'] });
    const logs: string[] = [];
    expect(resolvePartialResumeSkipExclude({ AFFECTED_PARTIAL_RESUME: '1', [PC_TEST_PARTIAL_SKIP_LIST_ENV]: path }, (line) => logs.push(line)))
      .toEqual(['lib/\\(a\\).integration.test.ts']);
    expect(logs[0]).toContain('partial run remains non-green');
    expect(resolvePartialResumeSkipExclude({ AFFECTED_PARTIAL_RESUME: '1', [PC_TEST_PARTIAL_SKIP_LIST_ENV]: listFile('bad') }))
      .toEqual([]);
  });

  it('runs fresh after a runtime change or for a legacy unbound partial list', () => {
    const list = { schema: PARTIAL_SKIP_LIST_SCHEMA, taskKey: 'integration', sourceCommit: 'a', sourceDigest: 'b',
      files: ['lib/a.integration.test.ts'] };
    const previous = listFile({ ...list, runnerIdentity: executedSourceRunnerIdentity() });
    vi.mocked(runtimeProof.captureCurrentRuntimeProofIdentity).mockReturnValue(null);
    const env = { AFFECTED_PARTIAL_RESUME: '1' };
    expect(resolvePartialResumeSkipExclude({ ...env, [PC_TEST_PARTIAL_SKIP_LIST_ENV]: previous }, () => {})).toEqual([]);
    expect(resolvePartialResumeSkipExclude({ ...env, [PC_TEST_PARTIAL_SKIP_LIST_ENV]: listFile(list) }, () => {})).toEqual([]);
  });
});
