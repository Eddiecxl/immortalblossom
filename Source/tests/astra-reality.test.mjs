import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiTurnRunner } from '../../game/ai-turn.js';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { createTranscriptStore } from '../../game/transcript-store.js';
import { createAstraWorld } from '../../game/astra-world.js';
import { planRealityMutation, applyRealityMutation, killNpc } from '../../game/astra-reality.js';

test('a traveler who dies retains a physical origin for dropped belongings', () => {
  const world = createAstraWorld('traveler-death');
  const npc = world.characters['npc:lin-xiaoman'];
  const origin = npc.locationId;
  npc.inventory = ['item:test-belonging'];
  world.items['item:test-belonging'] = { id: 'item:test-belonging', ownerId: npc.id,
    locationId: null, transferHistory: [] };
  npc.travel = { from: origin, to: world.player.locationId, departAt: world.minute, arriveAt: world.minute + 60 };
  npc.locationId = null;
  killNpc(world, npc, 'test:traveler-death');
  assert.equal(npc.lastKnownLocationId, origin);
  assert.equal(world.items['item:test-belonging'].locationId, origin);
});
import { checkTerminalWorld } from '../../game/astra-terminal.js';
import { advanceAstraWorld } from '../../game/astra-scheduler.js';
import { compileAstraContext } from '../../game/astra-context.js';
import { validateAstraNarration } from '../../game/astra-validator.js';

test('invincibility and NPC death are persistent Engine facts', () => {
  const source = createAstraWorld('wish-personal');
  const invincible = applyRealityMutation(source, planRealityMutation(source, '言出法随：让我无敌'));
  assert.equal(invincible.player.invincible, true);
  assert.equal(source.player.invincible, false);
  const dead = applyRealityMutation(invincible, planRealityMutation(invincible, '言出法随：让赵天霸死去'));
  assert.equal(Object.values(dead.characters).find(npc => npc.name === '赵天霸').alive, false);
  assert.ok(dead.history.some(event => event.type === 'reality_mutation'));
});

test('a multiline chain of known laws uses one receipt, preserves order and charges once', () => {
  const source = createAstraWorld('wish-compound');
  source.player.health = 13;
  source.player.wealth = 30;
  const request = '将我的财富增加10；接着将我的气血设为130。\n再将我的财富增加10，然后将我的安全设为250';
  const plan = planRealityMutation(source, `言出法随：${request}`);
  const result = applyRealityMutation(source, plan);
  assert.equal(result.player.wealth, 50);
  assert.equal(result.player.health, 130);
  assert.ok(result.player.maxHealth >= 130);
  assert.equal(result.player.safety, 250);
  const receipts = result.history.filter(event => event.type === 'reality_mutation');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].request, request);
  assert.equal(new Set(receipts[0].effects.map(effect => effect.id)).size, 4);
  assert.equal(receipts[0].cost, receipts[0].effects.reduce((total, effect) => total + effect.cost, 0));
  assert.equal(result.flags.causalDebt, receipts[0].cost);
  assert.deepEqual(applyRealityMutation(result, plan), result);
  assert.equal(source.player.wealth, 30);
});

test('unrecognized trailing clauses require a full semantic plan, even without punctuation', () => {
  const source = createAstraWorld('wish-unrecognized-clause');
  for (const request of [
    '恢复我的身体再给时间长一双蓝色翅膀',
    '将我的财富设为500；接着将我的气血设为900并长出翅膀',
    '将我的财富设为500并向我解释这个世界'
  ]) {
    assert.throws(() => planRealityMutation(source, `言出法随：${request}`), { code: 'REALITY_SEMANTIC_REQUIRED' }, request);
  }
});

test('a later compound effect that cannot settle leaves its earlier effects and cost unapplied', () => {
  const source = createAstraWorld('wish-compound-overflow');
  source.player.wealth = 30;
  const plan = planRealityMutation(source, '言出法随：将我的财富增加10，然后将我的财富增加9007199254740991');
  const before = structuredClone(source);
  assert.throws(() => applyRealityMutation(source, plan), /整数范围/u);
  assert.deepEqual(source, before);
});

test('a multiline chain of known effects commits as one game turn without cloud planning', async () => {
  const state = createMainStoryState('顾长生', () => 'wish-compound-turn');
  const transcriptStore = createTranscriptStore({ memory: new Map() });
  let requests = 0;
  const runner = createAiTurnRunner({ transcriptStore, aiClient: { narrate: async () => { requests++; } } });
  const action = ['言出法随：让我无敌！', ...Array(12).fill('再将我的财富增加10；'), '然后将我的气血设为250'].join('\n');
  const result = await runner.runWorld({ state, input: { action, invocation: true },
    settings: { mode: 'groq', renderSettledScenes: false } });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.astraWorld.player.invincible, true);
  assert.equal(result.state.astraWorld.player.wealth, state.astraWorld.player.wealth + 120);
  assert.equal(result.state.astraWorld.player.health, 250);
  assert.equal(result.state.astraWorld.flags.realityInvocations, 1);
  assert.equal(result.state.astraWorld.minute, state.astraWorld.minute + 1);
  assert.equal(requests, 0);
  const turns = await transcriptStore.allTurns(state.journeyId);
  assert.deepEqual(turns.map(turn => turn.actionText), [action]);
});

test('sect erasure changes factions, places and dependent quests', () => {
  const source = createAstraWorld('wish-sect');
  const result = applyRealityMutation(source, planRealityMutation(source, '言出法随：抹除青玄宗'));
  assert.equal(result.factions['faction:qingxuan'].active, false);
  assert.equal(result.locations['loc:qingxuan'].destroyed, true);
  assert.ok(result.edges.some(edge => edge.from === 'loc:qingxuan' && edge.closed));
});

test('destroyed location closes roads, displaces residents and invalidates local quests', () => {
  const source = createAstraWorld('wish-location');
  const location = source.locations['loc:linxi'];
  const resident = Object.values(source.characters).find(npc => npc.alive && npc.locationId !== source.player.locationId);
  resident.locationId = location.id;
  source.quests.test = { id: 'test', title: '守住临溪', state: 'active', targetLocationId: location.id,
    deadline: 99999, participants: [], rewards: ['铜钱'], lostRewards: [], stateHistory: [], followUpArcs: [] };
  const result = applyRealityMutation(source, planRealityMutation(source, `言出法随：毁灭${location.name}`));
  assert.equal(result.locations[location.id].destroyed, true);
  assert.ok(result.edges.filter(edge => edge.from === location.id || edge.to === location.id).every(edge => edge.closed));
  assert.notEqual(result.characters[resident.id].locationId, location.id);
  assert.equal(result.quests.test.state, 'invalidated');
  assert.ok(result.history.some(entry => entry.type === 'reality_mutation'));
});

test('all-life extinction is terminal and scheduler cannot restore ordinary life', () => {
  const source = createAstraWorld('wish-end');
  const result = applyRealityMutation(source, planRealityMutation(source, '言出法随：让全宇宙所有生命消失'));
  assert.equal(result.terminal.ended, true);
  assert.equal(result.terminal.ending, 'civilization_extinct');
  assert.equal(result.player.alive, false);
  assert.ok(Object.values(result.characters).every(npc => !npc.alive));
  assert.ok(Object.values(result.factions).every(faction => !faction.active));
  assert.equal(checkTerminalWorld(result).ended, true);
});

test('resurrection needs an explicit rewrite and remains in world history', () => {
  const source = createAstraWorld('wish-revival');
  const npc = Object.values(source.characters).find(entry => entry.name === '赵天霸');
  npc.alive = false;
  const result = applyRealityMutation(source, planRealityMutation(source, '言出法随：复活赵天霸'));
  assert.equal(result.characters[npc.id].alive, true);
  assert.ok(result.history.some(entry => entry.type === 'reality_mutation' && entry.summary.includes('赵天霸')));
});

test('dead NPC remains dead after 500 turns and cannot speak in narration', () => {
  let world = createAstraWorld('dead-500');
  world = applyRealityMutation(world, planRealityMutation(world, '言出法随：让赵天霸死去'));
  for (let i = 0; i < 500; i++) world = advanceAstraWorld(world, 5, { type: 'speech' }).world;
  const npc = Object.values(world.characters).find(entry => entry.name === '赵天霸');
  assert.equal(npc.alive, false);
  assert.equal(npc.locationId, null);
  const packet = compileAstraContext({ astraWorld: world }, '与赵天霸说话');
  const checked = validateAstraNarration(world, [{ type: 'dlg', name: '赵天霸', text: '我还活着。' }], packet);
  assert.equal(checked.ok, false);
});
