import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { migrateGameState } from '../../game/game-state.js';
import { compileAstraContext } from '../../game/astra-context.js';
import { buildAstraLocalMessages } from '../../game/astra-local-prompt.js';
import { propagateCausality } from '../../game/astra-causality.js';
import { evaluateCondition, validateConditionReferences, worldEntity } from '../../game/astra-expression.js';

async function settle(...args) {
  const { settleOpenRealityLaw } = await import('../../game/astra-open-law.js');
  return settleOpenRealityLaw(...args);
}

const setup = () => createMainStoryState('顾长生', () => 'open-reality-test');
const otherLocation = world => Object.keys(world.locations).find(id => id !== world.player.locationId);

test('an open law remains an active full declaration after migration and can be recalled by its tail', async () => {
  const state = setup();
  const declaration = '言出法随：从今以后，愿我的每段梦境都有回声。' + '（不同的回声只属于各自的梦境）'.repeat(140)
    + '\n当最后一颗雨珠落下，我听见赤瓷铃音。';
  const context = { statement: declaration, input: { action: declaration, invocation: true }, turnId: 'open-story-dream' };
  const { world } = await settle(state.astraWorld, context);
  const complete = migrateGameState({ ...state, astraWorld: world }, 'ai').astraWorld;
  const [law] = Object.values(complete.simulation.openLaws);
  assert.equal(law.declaration, declaration);
  assert.equal(law.state, 'active');
  assert.equal(law.sourceId, context.turnId);
  assert.equal(law.minute, state.astraWorld.minute);
  assert.equal(complete.player.health, state.astraWorld.player.health);
  assert.equal(state.astraWorld.simulation?.openLaws, undefined);
  const active = { op: 'eq', left: { entityId: law.id, field: 'state' }, right: 'active' };
  assert.doesNotThrow(() => validateConditionReferences(complete, active));
  assert.equal(evaluateCondition(complete, active), true);
  assert.equal(worldEntity(complete, law.id), null);

  const again = await settle(complete, context);
  assert.deepEqual(again.world, complete);
  complete.player.locationId = otherLocation(complete);
  const query = '那段赤瓷铃音的法则，最后会怎样？';
  const packet = compileAstraContext({ ...state, astraWorld: complete }, query);
  const authorView = packet.simulationFacts.openLaws.find(row => row.id === law.id);
  assert.equal(authorView.state, 'active');
  assert.equal(authorView.explicitMatch, true);
  assert.match(authorView.declaration, /当最后一颗雨珠落下，我听见赤瓷铃音/u);
  packet.playerTurn = { speech: query, action: '' };
  assert.match(buildAstraLocalMessages(packet)[1].content, /赤瓷铃音/u);
});

test('a named remote law has no accidental witnesses or reports for unrelated people at the casting location', async () => {
  const state = setup();
  const target = state.astraWorld.characters['npc:lin-xiaoman'];
  target.locationId = otherLocation(state.astraWorld);
  const declaration = '言出法随：林小满每逢下雨就能尝到时辰的滋味';
  const result = await settle(state.astraWorld, { statement: declaration, input: { action: declaration }, turnId: 'private-time-taste' });
  const world = propagateCausality(result.world);
  const [law] = Object.values(world.simulation.openLaws);

  assert.deepEqual(law.targetIds, [target.id]);
  assert.deepEqual(law.witnessIds, []);
  assert.equal(law.scope, 'targets');
  assert.ok(!world.simulation.pendingReports.some(report => report.eventId === law.id));
  const unrelated = compileAstraContext({ ...state, astraWorld: world }, '你想歇一歇吗？');
  assert.strictEqual(unrelated.simulationFacts.openLaws, undefined);
  assert.ok(!unrelated.history.some(event => event.id === law.id));
  assert.equal(compileAstraContext({ ...state, astraWorld: world }, '林小满能尝到时辰吗？').simulationFacts.openLaws[0].id, law.id);
});

test('an ambiguous name never grants an unrelated person access to a targeted law', async () => {
  const state = setup();
  const world = state.astraWorld;
  const target = world.characters['npc:lin-xiaoman'];
  world.characters['npc:cast-0'].name = target.name;
  const declaration = '言出法随：让林小满触到月光里的温度';
  const settled = await settle(world, { statement: declaration, input: { action: declaration }, turnId: 'ambiguous-target-law' });
  const [law] = Object.values(settled.world.simulation.openLaws);
  assert.equal(law.scope, 'targets');
  assert.deepEqual(law.targetIds, []);
  assert.deepEqual(law.witnessIds, []);
});

test('a local environmental law remembers its real witnesses and never spreads simply because they were there', async () => {
  const state = setup();
  const declaration = '言出法随：让这里的雨滴学会唱晚歌';
  const { world, blocks } = await settle(state.astraWorld, { statement: declaration, input: { action: declaration }, turnId: 'singing-rain' });
  propagateCausality(world);
  const [law] = Object.values(world.simulation.openLaws);
  const witness = world.characters['npc:lin-xiaoman'];

  assert.equal(law.scope, 'location');
  assert.match(blocks[0].text, /这里的雨滴学会唱晚歌/u);
  assert.doesNotMatch(blocks[0].text, /言出法随：|让这里/u);
  assert.ok(law.witnessIds.includes(witness.id));
  assert.equal(world.simulation.beliefs[witness.id + '|' + law.id]?.mode, 'witness');
  assert.ok(!world.simulation.pendingReports.some(report => report.eventId === law.id));
  const local = compileAstraContext({ ...state, astraWorld: world }, '我听屋檐外的声音');
  assert.ok(local.simulationFacts.openLaws[0].knownByIds.includes(witness.id));
  assert.equal(local.simulationFacts.openLaws[0].explicitMatch, false);
  world.player.locationId = otherLocation(world);
  const remote = compileAstraContext({ ...state, astraWorld: world }, '这里今天天气怎样？');
  assert.ok(!remote.simulationFacts.openLaws);
});
