import { realityStatementForTurn, readExactPlayerTurnInput } from './player-turn.js';

export function isPendingLaw(record) {
 return Boolean(record?.input && realityStatementForTurn(record.input));
}

export function shouldSettleQueuedLaw(record,{now=Date.now(),manual=false}={}) {
 return Boolean(isPendingLaw(record)&&record.queued&&!record.paused&&(manual||now-Date.parse(record.createdAt)>=30_000));
}

export function queuedLawBeforeInput(record,input) {
  if (!shouldSettleQueuedLaw(record,{manual:true})) return null;
  const saved=readExactPlayerTurnInput(record.input), next=readExactPlayerTurnInput(input);
  return saved.speech===next.speech && saved.action===next.action && saved.invocation===next.invocation ? null : record;
}

// The uncommitted turn lives outside the world checkpoint. Retrying the same
// input at the same revision reuses its queue job, including after page reload.
export function createPendingTurns(storage=globalThis.localStorage,idFactory=()=>crypto.randomUUID()){
 const key='luoxian_pending_cloud_turn_v1';
 function raw(){try{return JSON.parse(storage?.getItem(key)||'null');}catch{return null;}}
 function clear(){const previous=raw();if(previous?.id)for(let attempt=0;attempt<3;attempt++)
  storage?.removeItem?.('luoxian_cloud_request:'+previous.id+':narrative:'+attempt);
  storage?.removeItem?.(key);
 }
 return {
  read(state){const previous=raw();return previous&&state&&previous.journeyId===state.journeyId&&previous.revision===state.revision?previous:null;},
  markQueued(state,id){
   const previous=this.read(state);
   if(previous?.id===id&&!previous.queued)storage?.setItem(key,JSON.stringify({...previous,queued:true}));
  },
  pause(state,id,error,{retryWithNewId=false}={}){
   const previous=this.read(state);
   if(previous?.id!==id)return;
   storage?.setItem(key,JSON.stringify({...previous,paused:true,error,retryWithNewId}));
  },
  prepare(state,input,settings){
   const route=JSON.stringify({mode:settings.mode,preferred:settings.preferred,models:settings.models});
   const previous=this.read(state);
   if(previous&&!previous.retryWithNewId&&JSON.stringify(previous.input)===JSON.stringify(input)&&previous.route===route){
    if(!previous.paused)return previous;
    const {paused,error,retryWithNewId,...resumed}=previous;
    storage?.setItem(key,JSON.stringify(resumed));return resumed;
   }
   clear();const record={id:idFactory(),journeyId:state.journeyId,revision:state.revision,input,route,createdAt:new Date().toISOString()};
   storage?.setItem(key,JSON.stringify(record));return record;
  },clear
 };
}
