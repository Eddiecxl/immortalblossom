import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { createAiTurnRunner } from '../../game/ai-turn.js';
import { migrateGameState } from '../../game/game-state.js';
import { createStorage } from '../../game/storage.js';
import { createTranscriptStore } from '../../game/transcript-store.js';

const setup = () => createMainStoryState('顾长生', () => 'long-reality-turn');
const first = { type: 'entity.update', targetId: 'npc:lin-xiaoman', changes: { personality: '温和' } };
const last = { type: 'entity.update', targetId: 'player', changes: { wealth: 763 } };
const opening = '让林小满的性格改为温和（' + '平常待人耐心温和。'.repeat(240) + '）';
const ending = '然后把我的财富设为763';
const input = { action: '言出法随：' + opening + '；\n' + ending, invocation: true };
const options = { mode: 'groq', renderSettledScenes: false };
const makeResponse = (operations, coverage) => JSON.stringify({ worldPlan: { operations, coverage } });
const completeCoverage = [{ clauseId: 1, operationIndexes: [0] }, { clauseId: 2, operationIndexes: [1] }];
const requestFacts = request => JSON.parse(request.messages[1].content.split('\n')[0]);

test('a long law repairs a missing tail before saving all requested effects and the original input', async () => {
  const state = setup();
  const history = createTranscriptStore({ memory: new Map() });
  const requests = [];
  const runner = createAiTurnRunner({ transcriptStore: history, aiClient: { narrate: async (_, request) => {
    requests.push(request);
    return requests.length === 1
      ? makeResponse([first], completeCoverage.slice(0, 1))
      : makeResponse([first, last], completeCoverage);
  } } });
  const result = await runner.runWorld({ state, input, settings: options, transactionId: 'long-law-tail' });
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(r => requestFacts(r).command.action === input.action));
  assert.deepEqual(requestFacts(requests[0]).clauses.map(c => c.id), [1, 2]);
  assert.match(requests[1].messages.at(-1).content, /第\s*2\s*段/u);
  assert.equal(result.state.astraWorld.characters['npc:lin-xiaoman'].personality, '温和');
  assert.equal(result.state.astraWorld.player.wealth, 763);
  assert.equal(result.state.astraWorld.flags.realityInvocations, 1);
  const turns = await history.allTurns(state.journeyId);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].userText, input.action);
  assert.equal(turns[0].actionText, input.action);
});

test('one operation cannot claim two separate clauses and an incomplete law never mutates the save', async () => {
  const state = setup();
  const snapshot = structuredClone(state.astraWorld);
  const history = createTranscriptStore({ memory: new Map() });
  const runner = createAiTurnRunner({ transcriptStore: history, aiClient: { narrate: async () => makeResponse([first],
    [{ clauseId: 1, operationIndexes: [0] }, { clauseId: 2, operationIndexes: [0] }]) } });
  const result = await runner.runWorld({ state, input, settings: options });
  assert.equal(result.code, 'AI_REALITY_PLAN_PENDING');
  assert.match(result.retry.input, /财富设为763/u);
  assert.deepEqual(result.state.astraWorld, snapshot);
  assert.deepEqual(await history.allTurns(state.journeyId), []);
});

test('claiming coverage cannot substitute a different value for an exact numeric clause', async () => {
  const state = setup();
  let calls = 0;
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async () => {
      const proposed = ++calls === 1 ? { ...last, changes: { wealth: 762 } } : last;
      return makeResponse([first, proposed], completeCoverage);
    } } });
  const result = await runner.runWorld({ state, input: { ...input, action: '言出法随：让林小满变得温和\n把我的财富设为763' }, settings: options });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls, 2);
  assert.equal(result.state.astraWorld.player.wealth, 763);
});

test('numbered laws preserve a formatting preamble and scope constraint without demanding extra mutations', async () => {
  const state = setup();
  const action = '言出法随：请按以下要求执行：\n1. 让林小满变得温和\n2. 把我的财富设为763\n其他一切保持不变。';
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async (_, request) => {
      const facts = requestFacts(request);
      assert.equal(facts.command.action, action);
      assert.deepEqual(facts.clauses.map(clause => clause.id), [1, 2]);
      return makeResponse([first, last], completeCoverage);
    } } });
  const result = await runner.runWorld({ state, input: { action, invocation: true }, settings: options });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.astraWorld.player.wealth, 763);
});

test('an indexed plan may not swap the named targets of separate exact rename requests', async () => {
  const state = setup();
  const a = state.astraWorld.characters['npc:lin-xiaoman'];
  const b = Object.values(state.astraWorld.characters).find(npc => npc.name === '赵天霸');
  const action = `让${a.name}改名为柳青；让${b.name}改名为柳白`;
  let calls = 0;
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async () => {
      const ids = ++calls === 1 ? [b.id, a.id] : [a.id, b.id];
      return makeResponse(ids.map((targetId, i) => ({
        type: 'entity.update', targetId, changes: { name: ['柳青', '柳白'][i] }
      })), completeCoverage);
    } } });
  const result = await runner.runWorld({ state, input: { action, invocation: true }, settings: options });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls, 2);
  assert.equal(result.state.astraWorld.characters[a.id].name, '柳青');
  assert.equal(result.state.astraWorld.characters[b.id].name, '柳白');
});

test('a short law about a death rumor does not execute the death as a keyword match', async () => {
  const state = setup();
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async () => makeResponse([], []) } });
  const result = await runner.runWorld({ state, input: { action: '让林小满死亡的传闻从这座城里消失', invocation: true }, settings: options });
  assert.equal(result.code, 'AI_REALITY_PLAN_PENDING');
  assert.equal(result.state.astraWorld.characters['npc:lin-xiaoman'].alive, true);
});

test('a truncated local plan retries with the law prompt and larger plan-only response space', async () => {
  const state = setup();
  const requests = [];
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async (_, request) => {
      requests.push(request);
      if (requests.length === 1) throw Object.assign(new Error('truncated'), { code: 'AI_OUTPUT_TRUNCATED' });
      return makeResponse([first, last], completeCoverage);
    } } });
  const result = await runner.runWorld({ state, input, settings: { ...options, mode: 'local', localModelName: 'Qwen3' } });
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].maxTokens > requests[0].maxTokens);
  assert.match(requests[0].messages[1].content, /\/no_think/u);
  assert.ok(requests.every(r => requestFacts(r).command.action === input.action));
  assert.equal(result.state.astraWorld.player.wealth, 763);
});

test('a large request can retry a smaller author payload without dropping the original clauses', async () => {
  const state = setup();
  const requests = [];
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async (_, request) => {
      requests.push(request);
      if (requests.length === 1) throw Object.assign(new Error('body too large'), { code:'AI_BODY_TOO_LARGE', status:413 });
      return makeResponse([first, last], completeCoverage);
    } } });
  const result = await runner.runWorld({ state, input, settings: options });
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].messages[1].content.length < requests[0].messages[1].content.length - 1000);
  assert.deepEqual(requestFacts(requests[1]).clauses.map(clause => clause.id), [1, 2]);
  assert.equal(requestFacts(requests[1]).command.action, input.action);
  assert.equal(result.state.astraWorld.player.wealth, 763);
});

test('save normalization preserves the full law in an interrupted transaction journal', () => {
  const state = setup();
  const turn = { id: 'long-law-journal', kind: 'world', reality: true, actionText: input.action, userText: input.action,
    blocks: [{ type: 'narr', text: '敕令已经落定。' }] };
  const restored = migrateGameState({ ...state, transactionJournal: { type: 'ai-world-turn', turn } }, 'ai');
  assert.equal(restored.transactionJournal.turn.actionText, input.action);
  assert.equal(restored.transactionJournal.turn.userText, input.action);
  assert.equal(restored.transactionJournal.turn.reality, true);
});

test('a law saved before a chronicle write failure is recovered without another model request or charge', async () => {
  const values = new Map();
  const stateStore = createStorage({
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)
  }, { lockManager: null });
  const state = stateStore.saveAuto('ai', setup());
  const history = createTranscriptStore({ memory: new Map() });
  let calls = 0, diskReady = false;
  const transcriptStore = { ...history, appendTurn: async (journey, turn) => {
    if (!diskReady) throw new Error('chronicle unavailable');
    await history.appendTurn(journey, turn);
  } };
  const runner = createAiTurnRunner({ stateStore, transcriptStore, aiClient: { narrate: async () => {
    calls++;
    return makeResponse([first, last], completeCoverage);
  } } });
  const transactionId = 'long-law-chronicle';
  const result = await runner.runWorld({ state, input, settings: options, transactionId });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.historyPending, true);
  assert.equal(result.state.astraWorld.player.wealth, 763);
  const debt = result.state.astraWorld.flags.causalDebt;
  diskReady = true;
  const retry = await runner.runWorld({ state: stateStore.loadAuto('ai'), input, settings: options, transactionId });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.state.transactionJournal, null);
  assert.equal(retry.state.astraWorld.flags.realityInvocations, 1);
  assert.equal(retry.state.astraWorld.flags.causalDebt, debt);
  assert.equal(calls, 1);
  assert.equal((await history.allTurns(state.journeyId))[0].actionText, input.action);
});

test('retrying the same saved terminal law returns its existing turn', async () => {
  const history = createTranscriptStore({ memory: new Map() });
  const runner = createAiTurnRunner({ transcriptStore: history, aiClient: { narrate: async () => {
    throw new Error('known law should stay local');
  } } });
  const input = { action: '言出法随：毁灭整个世界' };
  const transactionId = 'long-law-terminal-replay';
  const first = await runner.runWorld({ state: setup(), input, settings: options, transactionId });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.state.astraWorld.terminal.ended, true);
  const retry = await runner.runWorld({ state: first.state, input, settings: options, transactionId });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.state.astraWorld.flags.realityInvocations, 1);
  assert.equal((await history.allTurns(first.state.journeyId)).length, 1);
});

test('an oversize command never applies the first local effect or calls a model', async () => {
  const state = setup();
  const wish = '让我无敌；' + '还有其他要求'.repeat(2001) + '。';
  let requests = 0;
  const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }),
    aiClient: { narrate: async () => { requests++; return makeResponse([first], []); } } });
  const result = await runner.runWorld({ state, input: { action: wish, invocation: true }, settings: options });
  assert.equal(result.code, 'REALITY_INPUT_TOO_LONG');
  assert.equal(result.retry.input, wish);
  assert.equal(result.state.astraWorld.player.invincible, false);
  assert.equal(requests, 0);
});
