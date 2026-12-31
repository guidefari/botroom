import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const effectTsgo = join(root, 'node_modules/.bin/effect-tsgo');
const sourceOxlintConfig = join(root, '.oxlintrc.json');
const sourceTsConfig = join(root, 'tsconfig.json');
const skipReason =
  !existsSync(effectTsgo) || !existsSync(sourceOxlintConfig) || !existsSync(sourceTsConfig)
    ? 'needs @effect/tsgo devDependency, .oxlintrc.json, and tsconfig.json'
    : false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function createFixture(t: TestContext, files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'botroom-effect-checks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await copyFile(sourceOxlintConfig, join(dir, '.oxlintrc.json'));
  const rawTsConfig: unknown = JSON.parse(await readFile(sourceTsConfig, 'utf8'));
  const rawOptions =
    isRecord(rawTsConfig) && isRecord(rawTsConfig.compilerOptions)
      ? rawTsConfig.compilerOptions
      : {};
  const compilerOptions: Record<string, unknown> = Object.fromEntries(
    Object.entries(rawOptions).filter(([key]) => key !== 'tsBuildInfoFile'),
  );
  compilerOptions.incremental = false;
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions, include: ['src/**/*.ts'] }, null, 2),
  );
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text);
  }
  return dir;
}

async function runTool(cwd: string, args: readonly string[], signal: AbortSignal) {
  try {
    const result = await exec(effectTsgo, [...args], {
      cwd,
      signal,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    return { code: 0, output: `${result.stdout}${result.stderr}` };
  } catch (error: unknown) {
    if (!isRecord(error)) {
      return { code: 1, output: String(error) };
    }
    const code = typeof error.code === 'number' ? error.code : 1;
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = typeof error.stderr === 'string' ? error.stderr : '';
    return { code, output: `${stdout}${stderr}` };
  }
}

const VALID_EFFECT_MODULE = [
  "import { Context, Effect, Layer, Match, Redacted, Schema } from 'effect';",
  '',
  "export class InvalidInput extends Schema.TaggedError<InvalidInput, { readonly brand: unique symbol }>()('InvalidInput', {",
  '  reason: Schema.String,',
  '}) {}',
  '',
  'export interface TokenConfigShape {',
  '  readonly secret: Redacted.Redacted<string>;',
  '}',
  '',
  "export class TokenConfig extends Context.Service<TokenConfig, TokenConfigShape>()('botroom/TokenConfig') {}",
  '',
  'export const TokenConfigTestLayer = Layer.succeed(TokenConfig, {',
  "  secret: Redacted.make('test-token'),",
  '});',
  '',
  "const ModeSchema = Schema.Literals(['strict', 'relaxed']);",
  '',
  "export const describeMode = Effect.fn('describeMode')(function* (raw: unknown) {",
  '  const mode = yield* Schema.decodeUnknownEffect(ModeSchema)(raw).pipe(',
  "    Effect.mapError(() => new InvalidInput({ reason: 'unsupported mode' })),",
  '  );',
  '  const config = yield* TokenConfig;',
  '  const label = Match.value(mode).pipe(',
  "    Match.when('strict', () => 'strict-mode'),",
  "    Match.when('relaxed', () => 'relaxed-mode'),",
  '    Match.exhaustive,',
  '  );',
  '  return `${label}:${Redacted.value(config.secret).length}`;',
  '});',
  '',
  'export const runSample = (raw: unknown): string =>',
  '  Effect.runSync(',
  '    describeMode(raw).pipe(',
  "      Effect.catchTag('InvalidInput', (error) => Effect.succeed(error.reason)),",
  '      Effect.provide(TokenConfigTestLayer),',
  '    ),',
  '  );',
  '',
].join('\n');

const UNSAFE_CASES: ReadonlyArray<{
  readonly name: string;
  readonly source: string;
  readonly lintPattern: RegExp;
}> = [
  {
    name: 'floating Effect value',
    source: [
      "import { Effect } from 'effect';",
      'export function dropEffect(): void {',
      '  Effect.succeed(1);',
      '}',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(floating-effect\)/,
  },
  {
    name: 'bare yield without star inside Effect.gen',
    source: [
      "import { Effect } from 'effect';",
      'export const brokenGen = Effect.gen(function* () {',
      '  const value = yield Effect.succeed(1);',
      '  return value;',
      '});',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(missing-star-in-yield-effect-gen\)/,
  },
  {
    name: 'returning an Effect inside Effect.gen',
    source: [
      "import { Effect } from 'effect';",
      'export const nestedGen = Effect.gen(function* () {',
      '  const base = yield* Effect.succeed(1);',
      '  return Effect.succeed(base + 1);',
      '});',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(return-effect-in-gen\)/,
  },
  {
    name: 'try/catch inside Effect.gen',
    source: [
      "import { Effect } from 'effect';",
      'export const tryCatchGen = Effect.gen(function* () {',
      '  try {',
      '    return yield* Effect.succeed(1);',
      '  } catch {',
      '    return 0;',
      '  }',
      '});',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(try-catch-in-effect-gen\)/,
  },
  {
    name: 'Effect.try without catch handler',
    source: [
      "import { Effect } from 'effect';",
      'export const parseUnsafe = (raw: string) => Effect.try(() => JSON.parse(raw));',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(effect-try-without-catch\)/,
  },
  {
    name: 'unhandled service requirements passed to Effect.runSync',
    source: [
      "import { Context, Effect } from 'effect';",
      "class MissingDep extends Context.Service<MissingDep, { readonly value: number }>()('botroom/MissingDep') {}",
      'const needsDep = Effect.gen(function* () {',
      '  const dep = yield* MissingDep;',
      '  return dep.value;',
      '});',
      'export const runMissing = () => Effect.runSync(needsDep);',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(missing-effect-context\)/,
  },
  {
    name: 'global Error in Effect failure channel',
    source: [
      "import { Effect } from 'effect';",
      "export const failGlobal = Effect.fail(new Error('boom'));",
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(global-error-in-effect-failure\)/,
  },
  {
    name: 'running Effect.runSync inside Effect.gen',
    source: [
      "import { Effect } from 'effect';",
      'export const runNested = Effect.gen(function* () {',
      '  const count = yield* Effect.succeed(1);',
      '  return count + Effect.runSync(Effect.succeed(2));',
      '});',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(run-effect-inside-effect\)/,
  },
  {
    name: 'unsafe Effect type assertion narrowing failure channel',
    source: [
      "import { Effect, Schema } from 'effect';",
      "class DomainFailure extends Schema.TaggedError<DomainFailure, { readonly brand: unique symbol }>()('DomainFailure', {",
      '  reason: Schema.String,',
      '}) {}',
      "export const hiddenFailure = Effect.fail(new DomainFailure({ reason: 'bad' })) as Effect.Effect<",
      '  number,',
      '  never',
      '>;',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(unsafe-effect-type-assertion\)/,
  },
  {
    name: 'unknown in Effect error channel',
    source: [
      "import { Effect } from 'effect';",
      'export const failUnknown = (reason: unknown): Effect.Effect<never, unknown> =>',
      '  Effect.fail(reason);',
      '',
    ].join('\n'),
    lintPattern: /effecttsgo\(any-unknown-in-error-context\)/,
  },
];

test(
  'valid Effect 4.2.3 code passes effect-tsgo tsrs and type-aware oxlint',
  { skip: skipReason },
  async (t) => {
    const dir = await createFixture(t, { 'src/valid.ts': VALID_EFFECT_MODULE });
    const tsrsResult = await runTool(dir, ['tsrs', '--noEmit', '-p', 'tsconfig.json'], t.signal);
    assert.equal(tsrsResult.code, 0, tsrsResult.output);
    const lintResult = await runTool(
      dir,
      ['oxlint', '--threads=2', '--type-aware', '--deny-warnings', 'src/valid.ts'],
      t.signal,
    );
    assert.equal(lintResult.code, 0, lintResult.output);
  },
);

test(
  'representative unsafe Effect patterns fail effect-tsgo type-aware oxlint',
  { skip: skipReason },
  async (t) => {
    for (const [index, sample] of UNSAFE_CASES.entries()) {
      const file = `src/unsafe-${index}.ts`;
      const dir = await createFixture(t, { [file]: sample.source });
      const lintResult = await runTool(
        dir,
        ['oxlint', '--threads=2', '--type-aware', '--deny-warnings', file],
        t.signal,
      );
      assert.notEqual(
        lintResult.code,
        0,
        `expected type-aware oxlint failure for ${sample.name}\n${lintResult.output}`,
      );
      assert.match(lintResult.output, sample.lintPattern, `${sample.name}:\n${lintResult.output}`);
    }
  },
);
