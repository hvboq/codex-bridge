import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UnsupportedModelError, type StructuredRunner } from '../src/app-server-client.js';
import { TranslationCache } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { protectPlaceholders, restorePlaceholders } from '../src/placeholders.js';
import { InputError, TranslationService } from '../src/translation-service.js';
import type { CodexModel, CodexModelSelection } from '../src/types.js';

const TEST_MODELS: CodexModel[] = [
  {
    id: 'gpt-5.6-sol',
    model: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    isDefault: true,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
  {
    id: 'gpt-5.6-terra',
    model: 'gpt-5.6-terra',
    displayName: 'GPT-5.6-Terra',
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
  {
    id: 'gpt-5.6-luna',
    model: 'gpt-5.6-runtime-luna',
    displayName: 'GPT-5.6-Luna',
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    inputModalities: ['text'],
  },
];

class FakeRunner implements StructuredRunner {
  readonly calls: Array<{ prompt: string; schema: object; model: string }> = [];

  async listModels(): Promise<CodexModel[]> {
    return TEST_MODELS.map((model) => ({ ...model }));
  }

  async resolveModel(requested?: string): Promise<CodexModel> {
    const value = requested && !['codex-bridge', 'codex-translator'].includes(requested)
      ? requested
      : 'gpt-5.6-sol';
    const model = TEST_MODELS.find(
      (entry) => entry.id === value || entry.model === value,
    );
    if (!model) {
      throw new UnsupportedModelError(value, TEST_MODELS.map((entry) => entry.id));
    }
    return { ...model };
  }

  async runStructured(
    prompt: string,
    schema: object,
    selection: CodexModelSelection,
  ): Promise<string> {
    this.calls.push({ prompt, schema, model: selection.model });
    if (prompt.includes('INPUT_JSON:')) {
      const values = JSON.parse(prompt.split('INPUT_JSON:\n')[1] ?? '[]') as Array<{
        source_text: string;
      }>;
      return JSON.stringify({ translations: values.map((value) => '번역:' + value.source_text) });
    }
    throw new Error('Unexpected structured prompt');
  }

  async runText(): Promise<never> {
    throw new Error('Translation tests must not use general text generation');
  }
}

test('micro-batches misses and persists cache hits', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-translation-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const [first, second] = await Promise.all([
    service.translate({ text: 'こんにちは', source: 'ja', target: 'ko' }),
    service.translate({ text: 'ありがとう', source: 'ja', target: 'ko' }),
  ]);

  assert.equal(first.translations[0], '번역:こんにちは');
  assert.equal(second.translations[0], '번역:ありがとう');
  assert.equal(runner.calls.length, 1);

  const repeated = await service.translate({ text: 'こんにちは', source: 'ja', target: 'ko' });
  assert.deepEqual(repeated.cached, [true]);
  assert.equal(runner.calls.length, 1);

  const reloaded = new TranslationCache(config.cacheFile, 100);
  await reloaded.initialize();
  const afterRestartRunner = new FakeRunner();
  const afterRestart = new TranslationService(config, afterRestartRunner, reloaded);
  const persisted = await afterRestart.translate({ text: 'ありがとう', source: 'ja', target: 'ko' });
  assert.deepEqual(persisted.cached, [true]);
  assert.equal(persisted.model, 'gpt-5.6-sol');
  assert.equal(afterRestartRunner.calls.length, 0);
});

test('separates cache, in-flight work, and micro-batches by resolved model', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-model-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const [solAlpha, solBeta, terraAlpha] = await Promise.all([
    service.translate({ text: 'Alpha', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Beta', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Alpha', model: 'gpt-5.6-terra' }),
  ]);

  assert.equal(solAlpha.model, 'gpt-5.6-sol');
  assert.equal(solBeta.model, 'gpt-5.6-sol');
  assert.equal(terraAlpha.model, 'gpt-5.6-terra');
  assert.deepEqual(runner.calls.map((call) => call.model), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
  ]);
  assert.match(runner.calls[0]?.prompt ?? '', /Alpha/);
  assert.match(runner.calls[0]?.prompt ?? '', /Beta/);

  const [cachedSol, cachedTerra] = await Promise.all([
    service.translate({ text: 'Alpha', model: 'gpt-5.6-sol' }),
    service.translate({ text: 'Alpha', model: 'gpt-5.6-terra' }),
  ]);
  assert.deepEqual(cachedSol.cached, [true]);
  assert.deepEqual(cachedTerra.cached, [true]);
  assert.equal(runner.calls.length, 2);
});

test('protects and restores game formatting tokens', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-token-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  const source = '<b>{name}</b> HP: %03d\\n[wait]';
  const result = await service.translate({ text: source, source: 'en', target: 'ko' });
  assert.equal(result.translations[0], '번역:' + source);
  assert.match(runner.calls[0]?.prompt ?? '', /__CXPH_/);
});

test('preserves placeholders containing dollar replacement sequences', async () => {
  const inputs = [
    "Cost: %1$'d gold",
    '[price=$$100] {reward:$$50}',
    'Hello {fmt:$`} world',
    '<span data-v="$&">ok</span>',
  ];
  for (const input of inputs) {
    const protectedText = protectPlaceholders(input);
    assert.ok(protectedText.placeholders.length > 0, input);
    assert.equal(restorePlaceholders(protectedText.text, protectedText.placeholders), input);
  }
  assert.throws(
    () => restorePlaceholders('bad __CXPH_0123456789X_0__', []),
    /unknown protected placeholder/i,
  );

  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-dollar-token-test-'));
  const config = testConfig(directory);
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const service = new TranslationService(config, new FakeRunner(), cache);
  const result = await service.translate({ text: inputs, source: 'en', target: 'ko' });
  assert.deepEqual(
    result.translations,
    inputs.map((input) => '번역:' + input),
  );
});

test('rejects oversized and malformed translation inputs', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-limit-test-'));
  const config = { ...testConfig(directory), maxTextChars: 3 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const service = new TranslationService(config, new FakeRunner(), cache);

  await assert.rejects(
    service.translate({ text: '1234' }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: ['valid', 1] as unknown as string[] }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', source: 1 as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', style: {} as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: 1 as unknown as string }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: '' }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', model: 'gpt-5.5-codex' }),
    (error: unknown) => error instanceof UnsupportedModelError,
  );
  await assert.rejects(
    service.translate(null as unknown as Parameters<TranslationService['translate']>[0]),
    (error: unknown) => error instanceof InputError,
  );
});

test('recovers the persistent cache queue after a write failure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-test-'));
  const cacheDirectory = path.join(directory, 'cache');
  const cacheFile = path.join(cacheDirectory, 'translations.jsonl');
  const cache = new TranslationCache(cacheFile, 100);
  await cache.initialize();

  await rm(cacheDirectory, { recursive: true, force: true });
  await writeFile(cacheDirectory, 'blocks directory creation', 'utf8');
  await assert.rejects(cache.set('first', 'one'));

  await rm(cacheDirectory, { force: true });
  await mkdir(cacheDirectory, { recursive: true });
  await cache.set('second', 'two');
  assert.match(await readFile(cacheFile, 'utf8'), /"key":"second"/);
});

test('protectPlaceholders avoids ReDoS and restorePlaceholders preserves dollar replacement patterns', () => {
  const adversarial = [
    '{' + 'a'.repeat(11_999),
    '%' + '0'.repeat(11_998) + '!',
    '<a'.repeat(6_000),
    '[a'.repeat(6_000),
  ];
  const startedAt = performance.now();
  for (const input of adversarial) {
    const protectedText = protectPlaceholders(input);
    assert.equal(protectedText.placeholders.length, 0);
  }
  assert.ok(performance.now() - startedAt < 500, 'placeholder protection exceeded ReDoS budget');

  const source = '{a:$&} {b:$$5} <tag data="$\'"> %1$s';
  const protectedTokens = protectPlaceholders(source);
  assert.equal(protectedTokens.placeholders.length, 4);
  assert.equal(
    restorePlaceholders(protectedTokens.text, protectedTokens.placeholders),
    source,
  );

  assert.throws(
    () => restorePlaceholders('unexpected __CXPH_0123456789X_0__', []),
    /unknown protected placeholder/i,
  );
});

test('rejects oversized translation metadata and oversized structured model outputs', async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-bounds-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...testConfig(directory), maxTextChars: 50 };
  const cache = new TranslationCache(config.cacheFile, 100);
  await cache.initialize();
  const runner = new FakeRunner();
  const service = new TranslationService(config, runner, cache);

  await assert.rejects(
    service.translate({ text: 'ok', source: 'x'.repeat(65) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', target: 'x'.repeat(65) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', style: 'x'.repeat(257) }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', context: ['x'.repeat(51)] }),
    (error: unknown) => error instanceof InputError,
  );
  const largeGlossary: Record<string, string> = {};
  for (let index = 0; index < 201; index += 1) {
    largeGlossary['k' + index] = 'v';
  }
  await assert.rejects(
    service.translate({ text: 'ok', glossary: largeGlossary }),
    (error: unknown) => error instanceof InputError,
  );
  await assert.rejects(
    service.translate({ text: 'ok', glossary: { term: 'x'.repeat(50) } }),
    (error: unknown) => error instanceof InputError,
  );

  runner.runStructured = async () => JSON.stringify({ translations: ['x'.repeat(1000)] });
  await assert.rejects(
    service.translate({ text: 'ok' }),
    /exceeded the configured safety limit/i,
  );
});

test('preserves new cache writes after recovering from a truncated final line', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-cache-trunc-test-'));
  const cacheFile = path.join(directory, 'translations.jsonl');
  await writeFile(
    cacheFile,
    JSON.stringify({ key: 'first', value: 'one', createdAt: '2026-01-01T00:00:00Z' }) +
      '\n{"key":"truncated","val',
    'utf8',
  );

  const cache = new TranslationCache(cacheFile, 100, true);
  await cache.initialize();
  assert.equal(cache.get('first'), 'one');
  await cache.set('second', 'two');

  const reloaded = new TranslationCache(cacheFile, 100, true);
  await reloaded.initialize();
  assert.equal(reloaded.get('first'), 'one');
  assert.equal(reloaded.get('second'), 'two');
});

test('does not corrupt normal percentage phrases while preserving printf format tokens', () => {
  const plainPercentages = [
    'Critical hit rate +50% damage',
    '100% HP restored',
    '50% off today!',
    'You have a 10% chance to win',
    '20% + 10% bonus',
    '10%-20% bonus',
  ];
  for (const text of plainPercentages) {
    const protectedText = protectPlaceholders(text);
    assert.deepEqual(protectedText.placeholders, [], text);
    assert.equal(protectedText.text, text, text);
  }

  const escapedPercent = protectPlaceholders('Progress: 100%%');
  assert.deepEqual(
    escapedPercent.placeholders.map((placeholder) => placeholder.value),
    ['%%'],
  );
  assert.equal(
    restorePlaceholders(escapedPercent.text, escapedPercent.placeholders),
    'Progress: 100%%',
  );

  const printfLine = "HP: %03d / %+05.2f / %-5.2f / %1$s / %1$'d";
  const protectedPrintf = protectPlaceholders(printfLine);
  assert.deepEqual(
    protectedPrintf.placeholders.map((placeholder) => placeholder.value),
    ['%03d', '%+05.2f', '%-5.2f', '%1$s', "%1$'d"],
  );
  assert.equal(
    restorePlaceholders(protectedPrintf.text, protectedPrintf.placeholders),
    printfLine,
  );
});

function testConfig(directory: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDirectory: directory,
    runtimeDirectory: path.join(directory, 'runtime'),
    cacheFile: path.join(directory, 'cache.jsonl'),
    tokenFile: path.join(directory, 'token.txt'),
    noAuth: false,
    reasoningEffort: 'low',
    requestTimeoutMs: 10_000,
    bodyLimitBytes: 100_000,
    maxTextChars: 10_000,
    maxBatchItems: 8,
    maxConcurrentGenerations: 2,
    batchWindowMs: 10,
    cacheMaxEntries: 100,
    cachePersistent: true,
    defaultSource: 'auto',
    defaultTarget: 'ko',
  };
}
