// Bound the author's view, never the durable world or its full validator packet.
export function compactNarrativePacket(source,{maxChars=7000}={}) {
  const packet=structuredClone(source);
  // The runtime keeps compatibility aliases for parsers, display and scene
  // memory. The author needs the exact speech/action once, not three copies.
  // Remove only byte-identical aliases; never shorten a player's command.
  const turn=packet.playerTurn;
  if(turn){
    const canonical=[turn.speech,turn.action].filter(value=>typeof value==='string'&&value.length);
    const aliases=new Set([...canonical,canonical.join('\n')]);
    if(canonical.length&&aliases.has(turn.text))delete turn.text;
    if(canonical.length&&aliases.has(packet.input))delete packet.input;
    if(canonical.length&&aliases.has(packet.turnHandoff?.previousInput))delete packet.turnHandoff.previousInput;
  }
  // The scene director exposes display and author aliases of the same last
  // exchange. Carry it once before evicting any actual world facts.
  if(typeof packet.turnHandoff?.focus==='string'&&packet.turnHandoff.focus===packet.turnHandoff.text)
    delete packet.turnHandoff.text;
  // Opaque lookup indexes are for the full validator, not prose generation.
  // The actual known evidence remains in memories/allowedSecrets/knownFacts.
  for(const npc of [...(packet.presentNpcs||[]),...(packet.departingNpcs||[])]){
    delete npc.knowledge;
    // A feared future is not evidence that a relative is ill or an attack occurred.
    delete npc.fears;
    if(Array.isArray(npc.goals)&&Array.isArray(npc.currentGoals)
      &&JSON.stringify(npc.goals)===JSON.stringify(npc.currentGoals))delete npc.goals;
  }
  // A witnessed appraisal is projected both as an NPC memory and as a
  // simulation belief. Carry one text with its evidence, within the same
  // holder's knowledge boundary; the full validator retains both records.
  const people=[...(packet.presentNpcs||[]),...(packet.departingNpcs||[])];
  if(Array.isArray(packet.simulationFacts?.beliefs))packet.simulationFacts.beliefs=
    packet.simulationFacts.beliefs.filter(belief=>{
      const npc=people.find(row=>row.id===belief.holderId);
      const memory=npc?.memories?.find(row=>row&&typeof row==='object'&&belief.eventId&&belief.summary
        &&(row.eventId===belief.eventId||String(row.eventId||'').startsWith(belief.eventId+':'))
        &&String(row.summary||'').includes(belief.summary));
      if(!memory)return true;
      const {holderId,eventId,summary,...evidence}=belief;
      (memory.beliefEvidence??=[]).push({...evidence,...(eventId!==memory.eventId?{eventId}:{})});return false;
    });
  const input=[packet.input,packet.playerTurn?.text,packet.playerTurn?.speech,packet.playerTurn?.action].filter(Boolean).join('\n');
  // UUID provenance is retained by the ledger/validator. The author needs the
  // witnessed facts and knowledge boundary, not every repeated storage key.
  for(const npc of people)if(Array.isArray(npc.memories))npc.memories=npc.memories.map(row=>{
    if(!row||typeof row!=='object')return row;
    const {id,eventId,...fact}=row;
    return {...fact,...(id&&input.includes(id)?{id}:{}),...(eventId&&(input.includes(eventId)||row.beliefEvidence)?{eventId}:{})};
  });
  const recalling=/(?:我|你).*(?:说过|说了|说的|讲过|提过|答复)|记得|复述|此前|承诺|约定/u.test(input);
  const recent=(packet.recentTurns||[]).slice(-4);
  packet.recentTurns=recent.map((turn,index)=>({id:turn.id,userText:turn.userText,summary:turn.summary,
    narrativeOpening:String(turn.narrativeOpening||(turn.blocks||[]).find(b=>b.type==='narr'&&!b.engineOwnedPlayerSpeech)?.text||'').slice(0,80),
    ...(recalling||index===recent.length-1?{dialogue:(turn.dialogue||(turn.blocks||[]).filter(b=>b.type==='dlg')).slice(-2)
      .map(b=>({name:b.name,text:String(b.text||'').slice(0,recalling?140:240)}))}:{})}));
  const referenced=row=>[row?.id,row?.name,row?.name?.split('·')[0],row?.title]
    .some(label=>typeof label==='string'&&label.length>0&&input.includes(label));
  const pinned=new Set([packet.conversation?.targetId,packet.player?.id,packet.location?.id].filter(Boolean));
  // An encounter can be aimed at the protagonist before the player names a
  // listener. Keep its real actor and dependencies, not just the prose cue.
  for(const key of ['targetId','subjectId','itemId','questId','locationId','destinationId']) {
    const id=packet.turnHandoff?.[key];if(typeof id==='string'&&id)pinned.add(id);
  }
  const collections=['presentNpcs','departingNpcs','items','activeQuests','numericFacts','nearbyLocations'];
  for(const key of collections)for(const row of packet[key]||[])if(referenced(row))pinned.add(row.id);
  const pinReferences=value=>{
    if(!value||typeof value!=='object')return;
    for(const [key,child] of Object.entries(value)){
      if(['entityId','itemId','fromId','toId','giverId','targetLocationId','ownerId'].includes(key)&&typeof child==='string')pinned.add(child);
      else if(child&&typeof child==='object')pinReferences(child);
    }
  };
  // These records are retained verbatim. Keep their entity/condition bindings too.
  for(const row of packet.simulationFacts?.commitments||[])pinReferences(row);
  for(const quest of packet.activeQuests||[])if(referenced(quest)||quest.giverId===packet.conversation?.targetId){pinned.add(quest.id);pinReferences(quest);}
  const essential=row=>pinned.has(row?.id)||referenced(row);
  let previousSize;
  do {
    previousSize=pinned.size;
    for(const key of collections)for(const row of packet[key]||[])if(essential(row))pinReferences(row);
  } while(pinned.size!==previousSize);
  const removeOne=(key,predicate)=>{
    const rows=packet[key];if(!Array.isArray(rows))return false;
    const index=rows.findIndex(predicate);if(index<0)return false;
    rows.splice(index,1);return true;
  };
  while(JSON.stringify(packet).length>maxChars){
    // Discard unrelated cast before the very memories retrieved for this input.
    if(removeOne('presentNpcs',row=>!essential(row)))continue;
    if(removeOne('items',row=>!essential(row)))continue;
    if(removeOne('activeQuests',row=>!essential(row)))continue;
    if(removeOne('nearbyLocations',row=>!essential(row)))continue;
    if(removeOne('nearbyEdges',row=>!pinned.has(row.to)&&!referenced(row)))continue;
    if(removeOne('numericFacts',row=>!essential(row)))continue;
    const optional=['history','recentHistory','dueEvents','rumors',...(!recalling?['recalledSummaries','memories']:[])];
    if(optional.some(key=>removeOne(key,row=>!essential(row))))continue;
    if(!recalling&&packet.recentTurns.length>1){packet.recentTurns.shift();continue;}
    if(packet.simulationFacts?.openLaws?.length>1){packet.simulationFacts.openLaws.pop();continue;}
    const memories=!recalling&&(packet.presentNpcs||[]).find(npc=>npc.memories?.length>2)?.memories;
    if(memories){memories.splice(1,1);continue;}
    // Never silently erase the target, a consent/ownership dependency or recalled
    // evidence to manufacture a request that fits. The caller preserves input.
    throw Object.assign(Error('本轮关键事实超过叙事预算；输入和世界保留，请缩小本轮涉及范围。'),{code:'AI_INPUT_BUDGET'});
  }
  return packet;
}
