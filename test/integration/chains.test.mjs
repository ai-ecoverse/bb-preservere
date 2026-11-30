import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { family } from '../../src/chain.ts';
import { createWorld } from './world.mjs';

const PINNED = [
  'pi:amazon-bedrock/global.anthropic.claude-opus-5-5',
  'pi:amazon-bedrock/global.openai.gpt-6.2-astra',
  'acp-grok:grok-4.7',
].join(' -> ');

describe('model families', () => {
  it('ignore regions, vendors, dates and versions of the same model', () => {
    assert.equal(family('amazon-bedrock/us.anthropic.claude-opus-5-5'), 'claude opus 5.5');
    assert.equal(family('claude-opus-5-5'), 'claude opus 5.5');
    assert.equal(
      family('amazon-bedrock/anthropic.claude-opus-4-5-20251101-v1:0'),
      'claude opus 4.5'
    );
    assert.equal(family('amazon-bedrock/global.openai.gpt-6.2-astra'), family('gpt-6.2-astra'));
    assert.notEqual(family('grok-4.7-build-fast'), family('grok-4.7'));
  });
});

describe('chains picked from the model list', () => {
  it('stay on the thread provider and region when it offers the same model', async () => {
    const world = createWorld({ settings: { chains: PINNED } });
    await world.load();
    world.addThread({
      id: 'thr_us',
      providerId: 'pi',
      model: 'amazon-bedrock/us.anthropic.claude-opus-5-5',
    });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_us'));
    assert.equal(world.lastExecution('thr_us').model, 'amazon-bedrock/us.openai.gpt-6.2-astra');
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_us'));
    assert.equal(world.lastExecution('thr_us').model, 'amazon-bedrock/global.xai.grok-4.7');
    assert.equal(world.calls('threads.spawn').length, 0);
    assert.deepEqual(world.metadata.get('thr_us').families, ['claude opus 5.5', 'gpt 6.2 astra']);
  });

  it('hand off to the picked provider when the thread provider lacks the model', async () => {
    const world = createWorld({
      settings: { chains: 'codex:gpt-6.2-astra -> claude-code:claude-opus-5-5' },
    });
    await world.load();
    world.addThread({ id: 'thr_codex', providerId: 'codex', model: 'gpt-6.2-astra' });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_codex'));
    const [spawn] = world.calls('threads.spawn');
    assert.equal(spawn[0].providerId, 'claude-code');
    assert.equal(spawn[0].model, 'claude-opus-5-5');
  });
});

describe('the chains rpc', () => {
  it('describes the default chain with what each name resolves to', async () => {
    const world = createWorld();
    await world.load();
    const view = await world.harness.behavior.callRpc('chains.get', null);
    assert.deepEqual(
      view.chains[0].map((entry) => [entry.displayName, entry.providerId, entry.resolved]),
      [
        ['opus-5.5', null, 'Pi · Claude Opus 5.5'],
        ['astra-6.2', null, 'Pi · GPT-6.2 Astra'],
        ['grok-4.7', null, 'Pi · Grok 4.7 (Global)'],
      ]
    );
    assert.equal(view.suggestion.providerId, 'pi');
    assert.equal(view.suggestion.model, 'amazon-bedrock/anthropic.claude-opus-4-5-20251101-v1:0');
  });

  it('saves picked models, names them from the catalog and announces the change', async () => {
    const world = createWorld();
    await world.load();
    const view = await world.harness.behavior.callRpc('chains.set', {
      chains: [
        ['codex:gpt-6.2-astra', 'claude-code:claude-opus-5-5', 'codex:gpt-6.2-astra', 'codex:nope'],
        [],
      ],
    });
    assert.deepEqual(
      view.chains[0].map((entry) => [entry.displayName, entry.providerName, entry.available]),
      [
        ['GPT-6.2 Astra', 'Codex', true],
        ['Opus 5.5', 'Claude Code', true],
        ['nope', 'Codex', false],
      ]
    );
    assert.equal(view.chains.length, 1);
    assert.deepEqual(view.suggestion, {
      providerId: 'claude-code',
      model: 'claude-opus-5-5',
      reasoningLevel: 'medium',
    });
    assert.deepEqual(world.harness.inspection.realtimeSignals.at(-1).channel, 'chains-changed');
    const cli = await world.harness.behavior.runCli(['chains']);
    assert.equal(cli.stdout, 'codex:gpt-6.2-astra -> claude-code:claude-opus-5-5 -> codex:nope\n');
  });

  it('has no suggestion when no provider lists a model', async () => {
    const world = createWorld({ catalogs: { pi: [] } });
    await world.load();
    const view = await world.harness.behavior.callRpc('chains.get', null);
    assert.equal(view.suggestion, null);
    assert.equal(view.chains[0][0].available, false);
  });
});

describe('the chains command', () => {
  it('replaces the chains', async () => {
    const world = createWorld();
    await world.load();
    const result = await world.harness.behavior.runCli([
      'chains',
      'set',
      'opus-5.5 -> grok-4.7; codex:gpt-6-astra',
    ]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'opus-5.5 -> grok-4.7\ncodex:gpt-6-astra\n');
  });

  it('refuses an empty chain', async () => {
    const world = createWorld();
    await world.load();
    const result = await world.harness.behavior.runCli(['chains', 'set', ' -> ']);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /no chain given/);
  });
});
