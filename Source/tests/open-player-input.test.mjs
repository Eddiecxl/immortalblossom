import test from 'node:test';
import assert from 'node:assert/strict';
import { createAstraOpening } from '../../game/astra-opening.js';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { createAiTurnRunner } from '../../game/ai-turn.js';
import { createTranscriptStore } from '../../game/transcript-store.js';

const settings = { mode:'groq', narrativePolicy:'playable', openInputOutcomes:true, autoAftermath:true };
const start = () => createAstraOpening(createMainStoryState('顾长生', () => 'accept-open-input')).state;
const offline = (code = 'AI_QUEUE_PENDING') => {
  const transcriptStore = createTranscriptStore({ memory:new Map() });
  const runner = createAiTurnRunner({ transcriptStore, aiClient:{ narrate:async () => {
    throw Object.assign(new Error('offline test'), { code, status:503 });
  } } });
  return { runner, transcriptStore };
};

test('a reachable ordinary gesture becomes a recorded action even when the author is queued', async () => {
  const state = start();
  const { runner, transcriptStore } = offline();
  const result = await runner.runWorld({ state, input:{ action:'我跳舞' }, settings, transactionId:'open-dance' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.memory.turnCount, state.memory.turnCount + 1);
  assert.equal(result.state.astraWorld.simulation.intents['open-dance'].outcome, 'performed');
  assert.match(result.blocks.map(b => b.text).join(''), /跳舞/u);
  assert.ok(Object.values(result.state.astraWorld.simulation.events).some(e => e.action === 'player_gesture'));
  assert.equal((await transcriptStore.allTurns(state.journeyId)).length, 1);
});

test('an impossible ordinary action persists as an attempt with a grounded result', async () => {
  const state = start();
  const { runner } = offline('AI_NETWORK_ERROR');
  const action = '我闭着眼一步跨进太阳里面';
  const result = await runner.runWorld({ state, input:{ action }, settings, transactionId:'open-sun' });
  assert.equal(result.ok, true, result.error);
  const world = result.state.astraWorld;
  assert.equal(world.player.locationId, state.astraWorld.player.locationId);
  assert.equal(world.simulation.intents['open-sun'].evidence, action);
  assert.equal(world.simulation.intents['open-sun'].outcome, 'attempted');
  assert.match(result.blocks[0].text, /试着/u);
});

test('unreachable inventory actions leave ownership intact and describe the failed attempt', async () => {
  const state = start();
  const world = state.astraWorld;
  const item = world.items['item:main-herb'];
  const target = world.characters['npc:lin-xiaoman'];
  item.ownerId = target.id;
  world.player.inventory = world.player.inventory.filter(id => id !== item.id);
  target.inventory.push(item.id);
  const { runner } = offline();
  const result = await runner.runWorld({ state, input:{ action:`使用${item.name}` }, settings, transactionId:'open-inventory' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.astraWorld.items[item.id].ownerId, target.id);
  assert.equal(result.state.astraWorld.simulation.intents['open-inventory'].outcome, 'blocked');
  assert.match(result.blocks.map(b => b.text).join(''), /未持有/u);
});

test('ordinary speech is heard, recorded, and does not turn a spoken claim into a law during an outage', async () => {
  const state = start();
  const { runner } = offline('AI_AUTH_FAILED');
  const speech = '林小满，我说我已经有三个月亮摆在背包里。';
  const result = await runner.runWorld({ state, input:{ speech }, settings, transactionId:'open-speech' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.turn.speech, speech);
  assert.equal(result.state.astraWorld.flags.realityInvocations, state.astraWorld.flags.realityInvocations);
  assert.ok(result.state.astraWorld.characters['npc:lin-xiaoman'].memories.some(m => m.summary.includes('三个月亮')));
  assert.deepEqual(result.state.astraWorld.player.inventory, state.astraWorld.player.inventory);
});

test('a mixed formal law grants exact known effects and a persistent literal world fact with the author offline', async () => {
  const state = start();
  const { runner } = offline();
  const action = '把我的财富设为723；让此地所有影子都长出银色的花';
  const result = await runner.runWorld({ state, input:{ action, invocation:true }, settings, transactionId:'open-mixed-law' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.astraWorld.player.wealth, 723);
  assert.equal(result.state.astraWorld.flags.realityInvocations, 1);
  assert.equal(result.turn.diagnostics.code, 'ENGINE_OPEN_LAW');
  assert.match(result.blocks.map(b => b.text).join(''), /银色的花/u);
});

test('an acknowledged cloud law job stays on its original transaction until the provider answers', async () => {
  const state = start();
  const history = createTranscriptStore({ memory:new Map() });
  const attempts = [];
  const runner = createAiTurnRunner({ transcriptStore:history, aiClient:{ narrate:async (_, request) => {
    attempts.push(request.transactionId);
    if (attempts.length === 1)
      throw Object.assign(new Error('queued'), { code:'AI_QUEUE_PENDING', status:202, jobId:'original-job' });
    return JSON.stringify({ worldPlan:{ operations:[
      { type:'entity.update',targetId:'npc:lin-xiaoman',changes:{personality:'温和'} }
    ] } });
  } } });
  const input = { action:'让林小满的性格变得温和',invocation:true };
  const transactionId = 'open-queued-law';
  const queued = await runner.runWorld({state,input,settings,transactionId});
  assert.equal(queued.code,'AI_QUEUE_PENDING');
  assert.deepEqual(queued.state.astraWorld,state.astraWorld);
  assert.equal((await history.allTurns(state.journeyId)).length,0);
  const completed = await runner.runWorld({state,input,settings,transactionId});
  assert.equal(completed.ok,true,completed.error);
  assert.equal(completed.state.astraWorld.characters['npc:lin-xiaoman'].personality,'温和');
  assert.equal(attempts[1],attempts[0]);
});

test('system dialogue can recall an active open law offline without advancing world time', async () => {
  const state = start();
  const { runner } = offline('AI_NOT_CONFIGURED');
  const law = await runner.runWorld({state,input:{action:'让这地方的影子开出银色的花',invocation:true},settings});
  assert.equal(law.ok,true,law.error);
  const answer = await runner.runSystem({state:law.state,input:'影子开的银色的花还在吗？',settings});
  assert.equal(answer.ok,true,answer.error);
  assert.match(answer.blocks[0].text,/银色的花/u);
  assert.equal(answer.state.astraWorld.minute,law.state.astraWorld.minute);
  assert.equal(answer.turn.kind,'system');
});
