import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createWorld } from './world.mjs';

const OPUS = 'amazon-bedrock/global.anthropic.claude-opus-5-6';
const ASTRA = 'amazon-bedrock/global.openai.gpt-6.2-astra';
const GROK = 'amazon-bedrock/global.xai.grok-4.7';

async function fallenBack() {
  const world = createWorld({ settings: { chains: 'opus-5.6 -> grok-4.7 -> astra-6.2' } });
  await world.load();
  world.addThread({ id: 'thr_a', providerId: 'pi', model: OPUS, reasoningLevel: 'medium' });
  await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
  world.setStatus('thr_a', 'active');
  assert.equal(world.lastExecution('thr_a').model, GROK);
  assert.equal(world.lastExecution('thr_a').reasoningLevel, 'low');
  return world;
}

describe('compacting after a switch', () => {
  it('runs the next turn on the model the thread had before the first switch', async () => {
    const world = await fallenBack();
    await world.idle('thr_a');
    await world.send('thr_a');
    assert.equal(world.lastExecution('thr_a').model, GROK);

    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    world.setStatus('thr_a', 'active');
    assert.equal(world.lastExecution('thr_a').model, ASTRA);
    world.addEvent('thr_a', 'thread/compacted', {});
    assert.equal(world.effectiveExecution('thr_a').model, ASTRA);
    await world.idle('thr_a');
    await world.send('thr_a');
    assert.equal(world.lastExecution('thr_a').model, OPUS);
    assert.equal(world.lastExecution('thr_a').reasoningLevel, 'medium');
    assert.deepEqual(world.metadata.get('thr_a').tried, []);
    assert.deepEqual(world.metadata.get('thr_a').families, []);

    await world.harness.behavior.emitThreadEvent('turn.failed', world.fail('thr_a'));
    assert.equal(world.lastExecution('thr_a').model, GROK);
    world.addEvent('thr_a', 'thread/compacted', {});
    world.setStatus('thr_a', 'idle');
    assert.equal((await world.send('thr_a')).action, 'wait');
    assert.equal((await world.redispatch('thr_a')).action, 'proceed');
    assert.equal(world.lastExecution('thr_a').model, OPUS);
    assert.equal(world.lastExecution('thr_a').reasoningLevel, 'medium');

    const status = await world.harness.behavior.runCli(['status', 'thr_a']);
    const { returnCount, returns } = JSON.parse(status.stdout);
    assert.equal(returnCount, 2);
    assert.deepEqual(
      returns.map(({ threadId, from, to }) => ({ threadId, from, to })),
      [
        { threadId: 'thr_a', from: `pi:${ASTRA}`, to: `pi:${OPUS}` },
        { threadId: 'thr_a', from: `pi:${GROK}`, to: `pi:${OPUS}` },
      ]
    );
  });

  it('leaves a model picked by hand after the switch alone', async () => {
    const world = await fallenBack();
    await world.bb.sdk.threads.update({ threadId: 'thr_a', model: ASTRA });
    world.addEvent('thr_a', 'thread/compacted', {});
    await world.idle('thr_a');
    await world.send('thr_a');
    assert.equal(world.lastExecution('thr_a').model, ASTRA);
    assert.equal(world.metadata.get('thr_a').armed, null);
    assert.equal(world.metadata.get('thr_a').returnCount, 0);
  });
});
