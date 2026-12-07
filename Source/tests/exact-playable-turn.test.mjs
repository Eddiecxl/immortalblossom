import test from 'node:test';
import assert from 'node:assert/strict';
import { createAstraOpening } from '../../game/astra-opening.js';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { createAiTurnRunner } from '../../game/ai-turn.js';
import { migrateGameState } from '../../game/game-state.js';
import { createTranscriptStore } from '../../game/transcript-store.js';

const setup = () => createAstraOpening(createMainStoryState('顾长生', () => 'exact-playable')).state;
const settings = {mode:'groq',narrativePolicy:'playable',openInputOutcomes:true,exactPlayerInput:true};
const rows = result => result.blocks.filter(block => block.type === 'player');
const asInput = blocks => blocks.map(({inputChannel,text}) => [inputChannel,text]);

test('the player sees and reloads both original input channels with typos, symbols and layout intact', async () => {
  const state = setup();
  const transcriptStore = createTranscriptStore({memory:new Map()});
  const runner = createAiTurnRunner({transcriptStore,aiClient:{narrate:async () => {
    throw Object.assign(new Error('offline'),{code:'AI_NOT_CONFIGURED'});
  } } });
  const speech = '  林小满，侬好啊＜nt＞\n\n 我写错惹。  ';
  const action = '\t 努力把石头托到月亮。\n原样；<>  ';
  const result = await runner.runWorld({state,input:{speech,action},settings,transactionId:'exact-raw'});
  assert.equal(result.ok,true,result.error);
  const expected = [['speech',speech],['action',action]];
  assert.deepEqual(asInput(rows(result)),expected);
  const saved = (await transcriptStore.allTurns(state.journeyId))[0];
  assert.equal(saved.speech,speech);
  assert.equal(saved.actionText,action);
  assert.deepEqual(asInput(rows(saved)),expected);
  const journal = migrateGameState({...result.state,transactionJournal:{type:'ai-world-turn',turn:result.turn}},'ai');
  assert.deepEqual(asInput(rows(journal.transactionJournal.turn)),expected);
});

test('an over-budget ordinary prompt settles locally and the long tail reaches the chronicle intact', async () => {
  const state = setup();
  const transcriptStore = createTranscriptStore({memory:new Map()});
  const action = '观察纸上的花纹。'.repeat(1550) + '\n最后一行是原样末尾：咣噹。 ';
  const runner = createAiTurnRunner({transcriptStore,aiClient:{narrate:async () => {
    throw Object.assign(new Error('provider budget'),{code:'AI_INPUT_BUDGET',status:413});
  } } });
  const result = await runner.runWorld({state,input:{action},settings,transactionId:'exact-long-ordinary'});
  assert.equal(result.ok,true,result.error);
  assert.equal(result.turn.diagnostics.code,'ENGINE_OPEN_INPUT');
  assert.deepEqual(asInput(rows(result)),[['action',action]]);
  assert.equal((await transcriptStore.allTurns(state.journeyId))[0].actionText,action);
});

test('a law can settle via the ledger using the same pending transaction without another provider attempt', async () => {
  const state = setup();
  const transcriptStore = createTranscriptStore({memory:new Map()});
  let calls = 0;
  const runner = createAiTurnRunner({transcriptStore,aiClient:{narrate:async () => {
    calls++;
    throw Object.assign(new Error('queued'),{code:'AI_QUEUE_PENDING',status:202,jobId:'provider-job'});
  } } });
  const text = '  让这地方的影子开出银色的花。\n  允许它们照原样念诗。  ';
  const input = {action:'言出法随：'+text,invocation:true};
  const transactionId='exact-local-law';
  const queued=await runner.runWorld({state,input,settings,transactionId});
  assert.equal(queued.code,'AI_QUEUE_PENDING');
  const result=await runner.runWorld({state,input,settings:{...settings,preferEngineOutcome:true},transactionId});
  assert.equal(result.ok,true,result.error);
  assert.equal(calls,1);
  assert.equal(result.state.astraWorld.flags.realityInvocations,1);
  assert.deepEqual(asInput(rows(result)),[['reality',text]]);
  const replay=await runner.runWorld({state:result.state,input,settings,transactionId});
  assert.equal(replay.ok,true,replay.error);
  assert.equal(replay.state.astraWorld.flags.realityInvocations,1);
});

test('ordinary author transport receives an uncorrected medium-length action and exact speech', async () => {
  const state=setup();
  const transcriptStore=createTranscriptStore({memory:new Map()});
  const speech='  我想鱻一下。\n ';
  const action='我看向檐下。'.repeat(340)+'末行不应被切掉。';
  const requests=[];
  const runner=createAiTurnRunner({transcriptStore,aiClient:{narrate:async (_,request) => {
    requests.push(request);
    return JSON.stringify({blocks:[{type:'narr',text:'我抬眼，檐下的竹影正落在石阶上。'}]});
  } } });
  const result=await runner.runWorld({state,input:{speech,action},settings,transactionId:'exact-model-both'});
  assert.equal(result.ok,true,result.error);
  assert.ok(requests.some(request=>request.messages.some(message=>message.content.includes('末行不应被切掉。'))));
  assert.deepEqual(asInput(rows(result)),[['speech',speech],['action',action]]);
});

test('the private companion reacts to a real breakthrough in the saved playback order', async () => {
  const state=setup();
  const transcriptStore=createTranscriptStore({memory:new Map()});
  const runner=createAiTurnRunner({transcriptStore,aiClient:{narrate:async()=>{
    throw new Error('no author needed for the primary effect');
  }}});
  const result=await runner.runWorld({state,input:{action:'让我直接踏入筑基境',invocation:true},
    settings:{...settings,autoAftermath:true},transactionId:'exact-breakthrough'});
  assert.equal(result.ok,true,result.error);
  const index=result.blocks.findIndex(block=>block.type==='sys' && /筑基/u.test(block.text));
  assert.ok(index>result.blocks.findIndex(block=>block.type==='narr'));
  const saved=(await transcriptStore.allTurns(state.journeyId))[0];
  assert.equal(saved.blocks[index].text,result.blocks[index].text);
  assert.equal(saved.blocks[index].sourceId,'exact-breakthrough');
  assert.equal(result.state.astraWorld.player.cultivation.realm,'foundation');
});
