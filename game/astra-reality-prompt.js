import {worldPlanPrompt} from './astra-plan-prompt.js';
import {ROLEPLAY_INTERPLAY_RULES} from './astra-narrative-style.js';
const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>value?.[k]!==undefined).map(k=>[k,structuredClone(value[k])]));
const LEAN_OPERATIONS = [
 'entity.update {targetId,changes:{name,gender,personality,occupation,description,physicalCondition,goals,currentGoals,health,maxHealth,wealth,safety,power,stability,population,risk,alive,destroyed,closed,locationId,cultivation:{realm,level,maxRealmId},invincible}}。稳定ID不变；只改明确要求的字段。',
 'entity.create {kind:"character|item|faction|location",entity:{id,name,gender,occupation,goals,description,ownerId,quantity,category,effects,locationId,homeId}}。物品category为weapon/armor/accessory/pill/document/material。',
 'relation.upsert/remove {fromId,toId,kind:"member|attachment|trust",weight:-1..1}；rule.upsert {rule:{id,trigger,condition,effects}}。',
 'effects: heal {target:"player",magnitude:"full"|number}, stat.delta {target:"player",field:"health|wealth|safety",magnitude:number}, cultivation.advance_major_realm {target:"player",magnitude:1..3}。',
 'condition:{op:"eq|ne|lt|lte|gt|gte|exists",left:{entityId,field},right:常量或实体引用}, all/any:{conditions:[]}, not:{condition}。每个操作都要有type；只在指令明确要求时设置条件。'
].join('\n');
const EXPERIENCE_OPERATION = 'experience.record {actorId,targetIds,kind:"contact|gesture|posture|sensation",description,evidence:本轮精确原文,claims?:[{entityId,field,value}]}：接触、姿态等无数值结果须保存真实经历，不必捏造受伤。生死、修为、持物、移动等须用对应实体操作。身体接触不自动改变对方意愿或好感。';
const RESOURCE_OPERATIONS = 'resource.transfer {itemId,fromId,toId}：交付真实持有的物品。effect.apply {itemId}：仅用于明确使用持有的生成物品；直接指定结果用实体改写。';
// Only the author's view is small: the original world, exact command and full
// transaction validator are unchanged. Named remote targets keep their IDs.
export function realityAuthorMessages(world,packet,input,{lean=false,clauses=[],modelName=''}={}){
 const command={speech:input.speech||'',action:input.action||''},text=[command.speech,command.action].join('\n');
 const planOnly=clauses.length>0;
 const singleLeanClause=lean&&clauses.length===1;
 const promptClauses = clauses.map(clause => {
  if (singleLeanClause) return {id:clause.id};
  if (lean && clause.text.length > 160) return {id:clause.id,startsWith:clause.text.slice(0,64)};
  return clause;
 });
 const anchoredClauses = promptClauses.some(clause => clause.startsWith);
 const rows=[world.player,...Object.values(world.characters),...Object.values(world.locations),...Object.values(world.factions),...Object.values(world.items)];
 const global=/全世界|整个世界|天下|所有人|每个人|全部人物|一切生灵/u.test(text);
 const ids=new Set(rows.filter(e=>e.name&&text.includes(e.name)||global&&world.characters[e.id]).map(e=>e.id));
 for(const npc of packet.presentNpcs||[])if(!lean||npc.id===packet.conversation?.targetId)ids.add(npc.id);
 for(const id of world.player.inventory||[])if(!lean||text.includes(world.items[id]?.name))ids.add(id);
 const selected=rows.filter(e=>ids.has(e.id)&&e.id!=='player');
 const fields=['id','name','gender','personality','occupation','physicalCondition','alive','destroyed','closed','locationId','homeId','factionId','cultivation','health','maxHealth','wealth','safety','power','stability','population','risk','ownerId','quantity','category','effects','goals','currentGoals','relationships','invincible'];
 const facts={command,...(planOnly?{clauses:promptClauses}:{}),focusId:packet.conversation?.targetId||null,minute:world.minute,player:pick(world.player,fields),targets:selected.map(e=>pick(e,fields)),cultivationRule:packet.cultivationRule,
  rules:Object.values(world.simulation?.rules||{}),worldRules:pick(world.rules,['spiritualEnergy','realmOrder','globalMaxRealmId']),currentLocation:pick(world.locations[world.player.locationId],['id','name','destroyed'])};
 const vocabulary=lean||planOnly?LEAN_OPERATIONS:worldPlanPrompt('reality');
 if(packet.simulationFacts?.openLaws?.length){
  facts.openLaws=lean?packet.simulationFacts.openLaws.slice(0,1):packet.simulationFacts.openLaws;
  facts.openLawRule=packet.simulationFacts.openLawRule;
 }
 if(!planOnly){
  const nearby=(packet.presentNpcs||[]).filter(npc=>ids.has(npc.id)&&npc.voiceCue);
  if(nearby.length)facts.castVoice=nearby.map(npc=>({id:npc.id,voiceCue:npc.voiceCue,relationships:npc.relationships}));
  if(packet.companionVoice)facts.companionVoice=packet.companionVoice;
 }
 const coverageExample=planOnly?JSON.stringify([{clauseId:clauses[0].id,operationIndexes:[0]}]):'';
 const output=planOnly
  ? [
    `只返回严格JSON，顶层只有worldPlan，其中包含operations数组和形如"coverage":${coverageExample}的覆盖清单。`,
    '按clauses原文顺序覆盖全部ID，每个ID对应一项coverage。operationIndexes从0开始按顺序连续编号，每个操作只对应一个子句，不得重复引用。',
    '每项操作都要实现所对应子句的结果。无法完整表达的子句列出空索引，不能把无关操作标作完成。保留有依赖的先后顺序与显式条件；保持原有实体ID，后续仍可引用本轮新建的实体。',
    '省去blocks、choices、说明和代码围栏。',
    ...(singleLeanClause?['唯一子句的正文就是command中的完整原始指令。']:[]),
    ...(anchoredClauses?['startsWith在command中标出该段开头，按顺序读到下一段，使用command的完整内容结算。']:[])
  ].join('\n')
  : '返回完整JSON {"blocks":[{"type":"narr","text":"一句简短结果"}],"worldPlan":{"operations":[]}}。用2至4个短blocks承接已发生的效果：实际在场者当场作出自然反应，sys可接着插话；不要只转述命令，不替玩家说话或选择。';
 const noThink=/^qwen3(?:[.\-]|\d|$)/iu.test(String(modelName).split(/[\\/]/u).at(-1))?'\n/no_think':'';
 return [{role:'system',content:[
  '言出法随按明确范围实现，凡人也可用。只把本轮完整指令转换成原子worldPlan，不遗漏子句，不扩展未指定结果，不用concept.defer，不重放旧事件。personality可改性格，明确效忠可用trust关联；改变后以当前性格和关系为准。Engine执行、保存和计算代价。',
  vocabulary,EXPERIENCE_OPERATION,RESOURCE_OPERATIONS,output,...(!planOnly?[ROLEPLAY_INTERPLAY_RULES]:[])
 ].join('\n')},{role:'user',content:JSON.stringify(facts)+noThink}];
}
