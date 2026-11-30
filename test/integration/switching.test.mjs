import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createWorld } from './world.mjs';

const OPUS = 'amazon-bedrock/global.anthropic.claude-opus-5-5';
const ASTRA = 'amazon-bedrock/global.openai.gpt-6.2-astra';
const GROK = 'amazon-bedrock/global.xai.grok-4.7';

async function piThread(options = {}) {
  const world = createWorld(options);
  await world.load();
  world.addThread({ id: 'thr_a', providerId: 'pi', model: OPUS, ...options.thread });
  return world;
}

describe('a content filter on the same provider', () => {
  it('retries the failed turn on the next model in the chain', async () => {
    const world = await piThread();
    const { errors } = await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_a')
    );
    assert.deepEqual(errors, []);
    assert.equal(world.threads.get('thr_a').model, ASTRA);
    assert.equal(world.lastExecution('thr_a').model, ASTRA);
    assert.equal(world.lastExecution('thr_a').reasoningLevel, 'high');
    assert.equal(world.queue.size, 0);
    const [retry] = world.calls('threads.retry');
    assert.equal(retry[0].turnRequestId, 'req_thr_a_1');
    assert.match(
      retry[0].reason,
      /Content filter on pi · Claude Opus 5\.5 \(Global\); switching to pi · GPT-6\.2 Astra \(Global\)/
    );
    const state = world.metadata.get('thr_a');
    assert.deepEqual(state.tried, [`pi:${OPUS}`]);
    assert.deepEqual(state.handled, ['req_thr_a_1']);
    assert.equal(state.switches.length, 1);
    assert.equal(state.switches[0].mode, 'retry');
  });

  it('moves on to the next untried model when the replacement is filtered too', async () => {
    const world = await piThread();
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    assert.equal(world.lastExecution('thr_a').model, GROK);
    assert.equal(world.lastExecution('thr_a').reasoningLevel, 'high');
    assert.deepEqual(world.metadata.get('thr_a').tried, [`pi:${OPUS}`, `pi:${ASTRA}`]);
  });

  it('stops once every model in the chain was tried', async () => {
    const world = await piThread({ settings: { handoff: false } });
    for (let index = 0; index < 3; index += 1) {
      await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    }
    assert.equal(world.calls('threads.retry').length, 2);
    assert.equal(world.lastExecution('thr_a').model, GROK);
    assert.deepEqual(world.metadata.get('thr_a').tried, [
      `pi:${OPUS}`,
      `pi:${ASTRA}`,
      `pi:${GROK}`,
    ]);
  });

  it('keeps the region of the model it starts from', async () => {
    const world = createWorld();
    await world.load();
    world.addThread({
      id: 'thr_us',
      providerId: 'pi',
      model: 'amazon-bedrock/us.anthropic.claude-opus-5-5',
    });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_us'));
    assert.equal(world.lastExecution('thr_us').model, 'amazon-bedrock/us.openai.gpt-6.2-astra');
  });

  it('falls back to the default reasoning level when the next model lacks the current one', async () => {
    const world = await piThread({
      settings: { chains: 'opus-5.5 -> grok-4.7' },
      thread: { reasoningLevel: 'medium' },
    });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    assert.equal(world.lastExecution('thr_a').model, GROK);
    assert.equal(world.lastExecution('thr_a').reasoningLevel, 'low');
  });

  it('ignores a late failure of a model it already switched away from', async () => {
    const world = await piThread();
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    world.addEvent('thr_a', 'client/turn/requested', {
      requestId: 'req_stray',
      execution: { model: OPUS, reasoningLevel: 'high', permissionMode: 'full' },
    });
    await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_a', { requestId: 'req_stray' })
    );
    assert.equal(world.calls('threads.retry').length, 1);
    assert.equal(world.threads.get('thr_a').model, ASTRA);
  });

  it('handles one failed request only once', async () => {
    const world = await piThread();
    const event = world.fail('thr_a');
    await world.harness.behavior.emitThreadEvent('turn.failed', event);
    await world.harness.behavior.emitThreadEvent('turn.failed', event);
    assert.equal(world.calls('threads.retry').length, 1);
  });
});

describe('failures that are not content filter errors', () => {
  it('leaves an overloaded provider alone', async () => {
    const world = await piThread();
    await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_a', { detail: 'Service overloaded', category: 'overloaded' })
    );
    assert.equal(world.calls('threads.retry').length, 0);
    assert.equal(world.calls('threads.update').length, 0);
    assert.equal(world.metadata.get('thr_a'), undefined);
  });

  it('treats a policy classification as a content filter unless that is turned off', async () => {
    const world = await piThread();
    await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_a', { detail: 'Refused', category: 'policy' })
    );
    assert.equal(world.calls('threads.retry').length, 1);
    const off = await piThread({ settings: { policyCategory: false } });
    await off.harness.behavior.emitThreadEvent(
      'turn.failed',
      off.fail('thr_a', { detail: 'Refused', category: 'policy' })
    );
    assert.equal(off.calls('threads.retry').length, 0);
  });

  it('matches the error text against a custom pattern', async () => {
    const world = await piThread({ settings: { filterPattern: 'guardrail_intervened' } });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    assert.equal(world.calls('threads.retry').length, 0);
    await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_a', { detail: 'stopReason guardrail_intervened' })
    );
    assert.equal(world.calls('threads.retry').length, 1);
  });

  it('does nothing while disabled', async () => {
    const world = await piThread({ settings: { enabled: false } });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    assert.equal(world.calls('threads.retry').length, 0);
  });
});

describe('switching provider', () => {
  it('hands off to a new thread when the next model lives on another provider', async () => {
    const world = createWorld({
      settings: { chains: 'astra-6.2 -> claude-code:opus-5.5 -> grok-4.7' },
    });
    await world.load();
    world.addThread({
      id: 'thr_codex',
      providerId: 'codex',
      model: 'gpt-6.2-astra',
      parentThreadId: 'thr_parent',
      title: 'Audit the parser',
    });
    const event = world.fail('thr_codex', {
      category: 'policy',
      detail: 'This content was flagged for possible cybersecurity risk.',
    });
    await world.harness.behavior.emitThreadEvent('turn.failed', event);
    const [spawn] = world.calls('threads.spawn');
    const args = spawn[0];
    assert.equal(args.providerId, 'claude-code');
    assert.equal(args.model, 'claude-opus-5-5');
    assert.equal(args.permissionMode, 'full');
    assert.deepEqual(args.environment, { type: 'reuse', environmentId: 'env_1' });
    assert.equal(args.parentThreadId, 'thr_parent');
    const [block] = args.input;
    assert.ok(
      block.text.startsWith(
        'Continue from @thread:thr_codex\n\nThat thread stopped because the content filter of codex · GPT-6.2 Astra blocked'
      )
    );
    assert.match(block.text, /do not retry it/);
    assert.equal(
      block.text.slice(block.mentions[0].start, block.mentions[0].end),
      '@thread:thr_codex'
    );
    assert.equal(block.mentions[0].resource.label, 'Audit the parser');
    const child = world.metadata.get('thr_spawned_1');
    assert.deepEqual(child.tried, ['codex:gpt-6.2-astra']);
    assert.equal(child.sourceThreadId, 'thr_codex');
    assert.equal(world.metadata.get('thr_codex').switches[0].threadId, 'thr_spawned_1');
  });

  it('does not offer the same model on another provider once it was filtered', async () => {
    const world = createWorld({ settings: { chains: 'astra-6.2 -> opus-5.5' } });
    await world.load();
    world.addThread({ id: 'thr_codex', providerId: 'codex', model: 'gpt-6.2-astra' });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_codex'));
    const [spawn] = world.calls('threads.spawn');
    assert.equal(spawn[0].providerId, 'pi');
    assert.equal(spawn[0].model, 'amazon-bedrock/anthropic.claude-opus-5-5');
    const child = 'thr_spawned_1';
    world.addThread({
      id: child,
      providerId: 'pi',
      model: 'amazon-bedrock/anthropic.claude-opus-5-5',
    });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail(child));
    assert.equal(world.calls('threads.spawn').length, 1);
    assert.equal(world.calls('threads.retry').length, 0);
  });

  it('hands off only once when the source thread fails again', async () => {
    const world = createWorld({ settings: { chains: 'astra-6.2 -> opus-5.5' } });
    await world.load();
    world.addThread({ id: 'thr_codex', providerId: 'codex', model: 'gpt-6.2-astra' });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_codex'));
    await world.harness.behavior.emitThreadEvent(
      'turn.failed',
      world.fail('thr_codex', { requestId: 'req_again' })
    );
    assert.equal(world.calls('threads.spawn').length, 1);
  });

  it('skips models on other providers when handoff is off', async () => {
    const world = createWorld({
      settings: { chains: 'astra-6.2 -> opus-5.5 -> astra-6', handoff: false },
    });
    await world.load();
    world.addThread({ id: 'thr_codex', providerId: 'codex', model: 'gpt-6.2-astra' });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_codex'));
    assert.equal(world.calls('threads.spawn').length, 0);
    assert.equal(world.lastExecution('thr_codex').model, 'gpt-6-astra');
  });

  it('ignores providers that are not available', async () => {
    const world = createWorld({
      settings: { chains: 'astra-6.2 -> opus-5.5' },
      available: ['codex'],
    });
    await world.load();
    world.addThread({ id: 'thr_codex', providerId: 'codex', model: 'gpt-6.2-astra' });
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_codex'));
    assert.equal(world.calls('threads.spawn').length, 0);
  });
});

describe('the preservere command', () => {
  it('shows and resets what a thread tried', async () => {
    const world = await piThread();
    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    const status = await world.harness.behavior.runCli(['status', 'thr_a']);
    assert.equal(status.exitCode, 0);
    assert.deepEqual(JSON.parse(status.stdout).tried, [`pi:${OPUS}`]);
    const reset = await world.harness.behavior.runCli(['reset'], { threadId: 'thr_a' });
    assert.equal(reset.exitCode, 0);
    assert.deepEqual(world.metadata.get('thr_a').tried, []);
  });

  it('asks for a thread when none is given', async () => {
    const world = await piThread();
    const result = await world.harness.behavior.runCli(['status']);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /no thread given/);
  });

  it('resolves each chain entry from the thread it runs in', async () => {
    const world = await piThread({
      settings: { chains: 'opus-5.5 -> astra-6.2 -> sonnet-9\ncodex:astra-6' },
    });
    const result = await world.harness.behavior.runCli(['resolve', 'thr_a']);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, new RegExp(`opus-5\\.5 → pi:${OPUS.replaceAll('.', '\\.')}`));
    assert.match(result.stdout, new RegExp(`astra-6\\.2 → pi:${ASTRA.replaceAll('.', '\\.')}`));
    assert.match(result.stdout, /sonnet-9 → not available/);
    assert.match(result.stdout, /codex:astra-6 → codex:gpt-6-astra/);
  });
});
