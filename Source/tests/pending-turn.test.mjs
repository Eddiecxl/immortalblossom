import test from 'node:test';
import assert from 'node:assert/strict';
import * as pendingModule from '../../game/pending-turn.js';
const {createPendingTurns}=pendingModule;
test('cancel and reload resume the same input transaction at the same authoritative revision',()=>{
 const values=new Map(),storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 let n=0;const state={journeyId:'seed-a',revision:8};const input={speech:'奇怪的问话',action:''};
 const route={mode:'groq',models:{groq:'qwen/model'}};
 const first=createPendingTurns(storage,()=>`tx-${++n}`).prepare(state,input,route);
 const resumed=createPendingTurns(storage,()=>`tx-${++n}`);
 assert.deepEqual(resumed.read(state).input,input);assert.equal(resumed.prepare(state,input,route).id,first.id);
 assert.notEqual(resumed.prepare({...state,revision:9},input,route).id,first.id);
});
test('different player input or branch never resumes a cached old world transaction',()=>{
 const values=new Map(),storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 let n=0;const pending=createPendingTurns(storage,()=>`tx-${++n}`),state={journeyId:'seed-a',revision:0},route={mode:'groq'};
 const old=pending.prepare(state,{speech:'你好',action:''},route);
 assert.equal(pending.read({...state,journeyId:'seed-b'}),null);
 assert.notEqual(pending.prepare(state,{speech:'走吧',action:''},route).id,old.id);
 pending.clear();assert.equal(pending.read(state),null);
});

test('a terminal law retains its full draft after reload and uses a fresh job on manual retry', () => {
 const values=new Map(),storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 const state = {journeyId:'seed-a',revision:8};
 const invocation = {speech:'',action:'言出法随：'+'保持草木原状。'.repeat(300)+'最后恢复气血。',invocation:true};
 const settings = {mode:'groq'};
 let id = 0;
 const pending = createPendingTurns(storage, () => `law-${++id}`);
 const first = pending.prepare(state, invocation, settings);
 pending.pause(state, first.id, '提案不完整', {retryWithNewId:true});

 const reloaded = createPendingTurns(storage, () => `law-${++id}`);
 const draft = reloaded.read(state);
 assert.equal(draft.paused, true);
 assert.equal(draft.error, '提案不完整');
 assert.equal(draft.input.action.endsWith('最后恢复气血。'), true);
 assert.equal(draft.input.action.length, invocation.action.length);
 assert.notEqual(reloaded.prepare(state, invocation, settings).id, first.id);
 assert.equal(Boolean(reloaded.read(state).paused), false);
});

test('the title screen has no pending turn when no journey is active', () => {
 const pending = createPendingTurns({getItem:()=>null});
 assert.equal(pending.read(null), null);
});

test('only a confirmed queued law can settle through the engine with the same transaction', () => {
 const values=new Map(),storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 const state={journeyId:'seed-a',revision:8};
 const input={speech:'',action:'言出法随：  新法则。\n  ',invocation:true};
 const pending=createPendingTurns(storage,()=> 'same-law');
 const record=pending.prepare(state,input,{mode:'groq'});
 const since=Date.parse(record.createdAt);
 assert.equal(pendingModule.shouldSettleQueuedLaw(record,{now:since+40_000}),false);
 pending.markQueued(state,record.id);
 const resumed=createPendingTurns(storage).read(state);
 assert.equal(resumed.id,record.id);
 assert.deepEqual(resumed.input,input);
 assert.equal(pendingModule.shouldSettleQueuedLaw(resumed,{now:since+29_999}),false);
 assert.equal(pendingModule.shouldSettleQueuedLaw(resumed,{now:since+30_000}),true);
 assert.equal(pendingModule.shouldSettleQueuedLaw(resumed,{now:since,manual:true}),true);
 assert.equal(pendingModule.shouldSettleQueuedLaw({...resumed,paused:true},{now:since,manual:true}),false);
});
test('a different new input cannot replace a law copied from an acknowledged queue', async () => {
  const { queuedLawBeforeInput } = await import('../../game/pending-turn.js');
  const input = {speech:'',action:'言出法随：  让影子开花\n  ',invocation:true};
  const pending = {id:'the-same-job',queued:true,input};
  assert.equal(queuedLawBeforeInput(pending,{speech:'我走过去',action:''}),pending);
  assert.equal(queuedLawBeforeInput(pending,input),null);
  assert.equal(queuedLawBeforeInput({...pending,paused:true},{action:'我走过去'}),null);
});
