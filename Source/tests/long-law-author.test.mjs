import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { compileAstraContext } from '../../game/astra-context.js';
import { realityAuthorMessages } from '../../game/astra-reality-prompt.js';
import { createV31HybridClient } from '../../game/v4-hybrid-client.js';

test('a complex law asks for clause-to-operation coverage and keeps the exact command and real target', () => {
  const state = createMainStoryState('顾长生', () => 'complete-law-author');
  const target = state.astraWorld.characters['npc:cast-4'];
  const clauses = [
    { id: 1, text: `让${target.name}改名为「柳青」` },
    { id: 2, text: '让她迁居河阳城' },
    { id: 3, text: '再把我的财富设为3000' }
  ];
  const input = { speech: '', action: '言出法随：' + clauses.map(clause => clause.text).join('；\n') };
  const packet = compileAstraContext(state, input.action, []);
  const [system, user] = realityAuthorMessages(state.astraWorld, packet, input, { clauses, lean: true });
  const facts = JSON.parse(user.content);

  assert.deepEqual(facts.command, input);
  assert.deepEqual(facts.clauses, clauses);
  assert.ok(facts.targets.some(entity => entity.id === target.id && entity.name === target.name));
  assert.match(system.content, /"coverage":\[\{"clauseId":1,"operationIndexes":\[0\]\}\]/u);
  assert.match(system.content, /只返回.*worldPlan/u);
  assert.match(system.content, /每个操作只对应一个子句/u);
  assert.doesNotMatch(system.content, /用2至4个短blocks/u);
  assert.match(system.content, /description,physicalCondition/u);
  assert.match(system.content, /power,stability,population,risk/u);
  assert.match(system.content, /resource\.transfer/u);
  assert.match(system.content, /effect\.apply/u);
});

test('a local Qwen law plan keeps complete facts and suppresses extended reasoning', () => {
  const state = createMainStoryState('顾长生', () => 'qwen-law-author');
  const input = { speech: '', action: '言出法随：让林小满改变职业' };
  const packet = compileAstraContext(state, input.action, []);
  for (const modelName of ['Qwen3', 'Qwen3-14B-Q4_K_M.gguf']) {
    const [, user] = realityAuthorMessages(state.astraWorld, packet, input, { modelName });
    assert.equal(user.content.split('\n').at(-1), '/no_think');
    assert.deepEqual(JSON.parse(user.content.split('\n')[0]).command, input);
  }
});

test('the lean author sends the exact long single clause only once', () => {
  const state = createMainStoryState('顾长生', () => 'lean-single-law');
  const text = '让林小满的性格改为' + '温和而直率、愿意对朋友诚心相待'.repeat(20);
  const input = { speech: '', action: '言出法随：' + text };
  const packet = compileAstraContext(state, input.action, []);
  const [system, user] = realityAuthorMessages(state.astraWorld, packet, input, { lean: true, clauses: [{ id: 1, text }] });

  assert.deepEqual(JSON.parse(user.content).command, input);
  assert.equal(user.content.split(text).length, 2);
  assert.deepEqual(JSON.parse(user.content).clauses, [{ id: 1 }]);
  assert.match(system.content, /唯一子句.*原始指令/u);
});

test('long law requests can reserve more output without raising the ordinary cap', async () => {
  const requests = [];
  const client = createV31HybridClient({ fetchImpl: async (path, options) => {
    if (path.endsWith('/status')) return Response.json({});
    requests.push({ path, ...JSON.parse(options.body) });
    return Response.json({ text: '{"worldPlan":{"operations":[]}}' });
  } });
  const messages = [{ role: 'user', content: '完整的敕令' }];

  await client.narrate({ mode: 'groq' }, { requestType: 'repair', realityPlan: true, maxTokens: 3200, messages });
  await client.narrate({ mode: 'local' }, { requestType: 'world', realityPlan: true, maxTokens: 2500, messages });
  await client.narrate({ mode: 'groq' }, { requestType: 'repair', maxTokens: 3200, messages });

  assert.deepEqual(requests.map(({ path, maxTokens }) => [path, maxTokens]), [
    ['/api/ai/cloud/generate', 3200],
    ['/api/ai/generate', 2500],
    ['/api/ai/cloud/generate', 1500]
  ]);
});
