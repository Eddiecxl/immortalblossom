import { assertSafeData, worldEntity, validateCondition, validateConditionReferences, evaluateCondition } from './astra-expression.js';
import { ensureSimulation, recordCausalEvent, captureWorldChanges, companionNotification, isSpeculativeInput } from './astra-causality.js';
import { applyNumericMutation } from './astra-variables.js';
import { resolveStructuredEffect, consumeGeneratedItem } from './astra-effects.js';
import { killNpc, relocateRealityActor, resurrectRealityNpc,destroyLocation, planKnownRealityEffect } from './astra-reality.js';
import { rewriteCultivation } from './astra-rules.js';
import { explicitRealityStatement, realityClauseEffectText } from './astra-reality-intent.js';
import { checkTerminalWorld } from './astra-terminal.js';
import { reconcileQuestArcs, respondQuestArc } from './astra-quests.js';
import { transferOwnedItem, offerCommitment, respondCommitment } from './astra-commitments.js';
import {resolveCombatExchange} from './astra-combat.js';
import {proposeStory,respondStory,reconcileStories} from './astra-story.js';
import{recordRealityExperience}from './astra-experience.js';
import{resolveAstraPronouns}from './astra-interaction.js';
export { evaluateCondition } from './astra-expression.js';
export const MAX_WORLD_PLAN_OPERATIONS = 24;
export const MAX_WORLD_PLAN_CHARS = 18000;

const domains = { character: 'characters', faction: 'factions', location: 'locations', item: 'items' };
const clean = (value, max = 400) => String(value || '').replace(/[<>\u0000-\u001f]/gu, '').trim().slice(0, max);
const fail = message => { throw new Error(message); };
function validId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9:_-]{1,99}$/u.test(id)
    || ['constructor', 'prototype', '__proto__'].includes(id)) fail('世界实体或规则编号无效。');
}
function requireEntity(world, id) { return worldEntity(world, id) || fail('提案引用了不存在的实体：' + id); }
function present(world, id) {
  const npc = world.characters[id];
  return !world.player.travel && npc?.alive && !npc.travel && npc.locationId === world.player.locationId;
}
function inputAction(context) {
  const action = context.input?.action || '';
  return /假如|如果|假设|不要|不想|开玩笑|「|“|"/u.test(action) ? '' : action;
}
function actionNamesItem(context,item,action){
  if(!item?.name)return false;
  const alias=item.name.split('·')[0];
  // Authorization cannot expand after earlier operations change ownership.
  // Keep destroyed instances too: a consumed A's full name cannot authorize B.
  const references=context.actionItems;
  const namedAction=references.filter(row=>row.id!==item.id&&row.name&&row.name.length>alias.length)
    .reduce((text,row)=>text.split(row.name).join(''),action);
  if(namedAction.includes(item.name))return true;
  return alias.length>=2&&namedAction.includes(alias)&&references.filter(row=>!row.destroyed
    &&row.ownerId==='player'&&String(row.name||'').split('·')[0]===alias).length===1;
}
const worldScope = value => /天下|全世界|整个世界|世界规则|世界法则|所有(?:人|生命|人物|势力|地点)|全部(?:人|生命|人物|势力|地点)/u.test(value);
const realityInput = context => String(context.realityStatement
  || [context.input?.action, context.input?.speech].find(value => value?.includes('言出法随'))
  || context.input?.action || context.input?.speech || '');
function authorizeScope(world, op, context) {
  if (!context.enforceScope || context.mode !== 'reality' || op.type === 'concept.defer') return;
  const input = realityInput(context);
  if(op.type.startsWith('story.')&&!/故事|剧情|计划|邀请|邀约|伏笔|线索|宴|赴约/u.test(input))fail('本轮言灵没有要求额外改写故事邀约或计划。');
  if (context.input?.invocation!==true&&!explicitRealityStatement(input)) fail('假设或询问不授权执行言灵。');
  if (worldScope(input)) return;
  const creative = /创造|诞生|变出|制造|炼成|出现|召唤|生成|造出/u.test(input);
  if (op.type === 'entity.create' && !creative) fail('本轮没有授权创造新实体。');
  if (op.type === 'quest.create' && !/任务|委托|目标/u.test(input)) fail('本轮没有授权创造委托。');
  const targetIds = op.type === 'experience.record'?[op.actorId,...(op.targetIds||[])]:op.type === 'entity.update' ? [op.targetId]
    : op.type.startsWith('relation.') ? [op.fromId, op.toId]
      : op.type === 'resource.transfer' ? [op.fromId, op.toId, op.itemId]
        : op.type === 'effect.apply' ? [op.itemId] : [];
  if (op.type.startsWith('relation.') && !/关系|所属|加入|脱离|信任|依恋|关联|结盟|忠诚|忠心|效忠|归顺|洗脑|服从|立场/u.test(input)) fail('本轮没有授权改写关系。');
  for (const id of targetIds) {
    if(op.type==='experience.record'&&id==='player'&&op.actorId==='player')continue; // Imperative "亲某人" has an implicit player actor, not a new numeric target.
    const entity = context.scopeEntities?.[id] || requireEntity(world, id);
    if (!(id === 'player' ? /我|自己|本人|主角/u.test(input) : input.includes(entity.name)||context.scopeReferents?.includes(id))) fail('言灵超出了明确指令中的目标范围。');
  }
  const remoteLocation = op.type === 'entity.create' ? op.entity.locationId || op.entity.homeId
    : op.type === 'quest.create' ? op.quest.targetLocationId
      : op.type === 'entity.update' ? op.changes?.locationId : null;
  if (remoteLocation && remoteLocation !== world.player.locationId
    && !input.includes(world.locations[remoteLocation]?.name || '\u0000')) fail('未指定新实体的远处落点。');
}
function effectsValid(effects, world) {
  if (!Array.isArray(effects) || !effects.length || effects.length > 8) fail('效果列表无效。');
  for (const effect of effects) {
    if (effect.condition) validateConditionReferences(world, effect.condition);
    if (!['cultivation.advance_major_realm', 'heal', 'stat.delta'].includes(effect?.type)
      || effect.target !== 'player') fail('效果没有可结算的类型或目标。');
    if (effect.type === 'stat.delta' && (!['health', 'wealth', 'safety'].includes(effect.field)
      || !Number.isSafeInteger(effect.magnitude) || Math.abs(effect.magnitude) > 1000000)) fail('属性效果数值无效。');
    if (effect.type === 'cultivation.advance_major_realm' && (!Number.isInteger(effect.magnitude)
      || effect.magnitude < 1 || effect.magnitude > 3)) fail('境界效果幅度无效。');
    if (effect.type === 'heal' && effect.magnitude !== 'full' && !(Number.isSafeInteger(effect.magnitude) && effect.magnitude > 0)) fail('治愈效果幅度无效。');
  }
}
function createEntity(world, operation, context) {
  if (context.mode !== 'reality') fail('普通输入不能凭空创造实体；可提出有真实来源的任务。');
  const { kind, entity } = operation;
  const domain = domains[kind];
  if (!domain || !entity?.id || !clean(entity.name, 60)) fail('新实体缺少类型、编号或名称。');
  if (worldEntity(world, entity.id)) fail('新实体编号已存在。');
  validId(entity.id);
  const base = { id: entity.id, name: clean(entity.name, 60), generated: true, originTurnId: context.turnId,
    createdAt: world.minute, description: clean(entity.description) };
  if (kind === 'character') {
    const locationId = entity.locationId || world.player.locationId;
    if (!world.locations[locationId] || world.locations[locationId].destroyed) fail('新人物的地点不可用。');
    world[domain][entity.id] = { ...base, alive: true, age: 20, gender: clean(entity.gender, 32),
      occupation: clean(entity.occupation, 60), locationId, homeId: locationId, factionId: null,
      cultivation: { realm: 'none', level: 0 }, physicalCondition: 'healthy', wealth: 0,
      inventory: [], relationships: {}, knowledge: [], memories: [], family: {}, goals: (entity.goals || []).map(x => clean(x, 100)).slice(0, 8),
      currentGoals: [], travel: null, simulationImportance: 'local' };
  } else if (kind === 'item') {
    effectsValid(entity.effects, world);
    const owner = requireEntity(world, entity.ownerId || 'player');
    if (!Array.isArray(owner.inventory) || owner.alive === false) fail('物品所有者无效。');
    const quantity = entity.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) fail('物品数量无效。');
    world[domain][entity.id] = { ...base, templateId: 'generated:' + entity.id, category: clean(entity.category, 30),
      ownerId: owner.id, locationId: owner.locationId, quantity, effects: structuredClone(entity.effects),
      durability: 100, destroyed: false, creationHistory: [{ minute: world.minute, source: context.turnId }], transferHistory: [] };
    owner.inventory.push(entity.id);
  } else if (kind === 'faction') {
    const homeId = entity.homeId || world.player.locationId;
    if (!world.locations[homeId] || world.locations[homeId].destroyed) fail('势力驻地无效。');
    world[domain][entity.id] = { ...base, active: true, homeId, power: 20, stability: 50, wealth: 0,
      leaderId: null, memberIds: [], territories: [], wars: [], relations: {} };
  } else world[domain][entity.id] = { ...base, destroyed: false, closed: false, population: 0,
    risk: 0, controllerFactionId: null, regionId: world.locations[world.player.locationId].regionId };
}
function updateEntity(world, op, context) {
  const target = requireEntity(world, op.targetId);
  const changes = op.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) fail('实体变化无效。');
  const kind = target.id === 'player' ? 'player' : Object.entries(domains).find(([, domain]) => world[domain]?.[target.id])?.[0];
  if (context.enforceScope) {
    const input = realityInput(context);
    const global = worldScope(input);
    const namedTarget = context.scopeEntities?.[target.id] || target;
    if (!global && !(target.id === 'player' ? /我|自己|本人|主角/u.test(input) : input.includes(namedTarget.name)||context.scopeReferents?.includes(target.id)))
      fail('言灵提案超出了玩家明确指定的目标范围。');
  }
  // JSON object key order has no gameplay meaning. Restore life before applying
  // requested attributes, and relocate last so resurrection's fallback location
  // cannot overwrite the explicit destination. Separate operations retain order.
  const priority = field => field === 'alive' ? 0 : field === 'locationId' ? 2 : 1;
  for (const [field, value] of Object.entries(changes).sort(([a], [b]) => priority(a) - priority(b))) {
    if (context.mode !== 'reality') fail('直接属性改写需要言出法随；普通动作须用有前置条件的效果或转移。');
    if(field==='personality'&&kind==='character'){
      if(typeof value!=='string'||!value.trim()||value.length>240)fail('人物性格须为明确且有界的文字。');
      target.personality=clean(value,240);
    } else if (['name', 'gender', 'occupation', 'description', 'physicalCondition'].includes(field)) {
      if (typeof value !== 'string' || !clean(value)) fail('身份属性无效。');
      target[field] = clean(value, field === 'description' ? 400 : 60);
    } else if (['goals', 'currentGoals'].includes(field)) {
      if (!Array.isArray(value) || value.some(x => typeof x !== 'string')) fail('人物目标无效。');
      target[field] = value.map(x => clean(x, 100)).slice(0, 8);
    } else if (['health', 'maxHealth', 'wealth', 'safety', 'power', 'stability', 'population', 'risk'].includes(field)) {
      applyNumericMutation(world, { kind, id: target.id, field, operation: 'set', value }, { reality: true });
    } else if (field === 'locationId' && ['player', 'character'].includes(kind)) {
      relocateRealityActor(world, target, value);
    } else if (field === 'cultivation' && ['player', 'character'].includes(kind)) {
      rewriteCultivation(world, target, value);
    } else if (field === 'invincible' && kind === 'player' && typeof value === 'boolean') {
      target.invincible = value;
    } else if(field==='destroyed'&&kind==='location'&&typeof value==='boolean'){
      if(value&&!target.destroyed)destroyLocation(world,target,context.turnId);
      else if(!value){target.destroyed=false;target.closed=false;}
    } else if(field==='closed'&&kind==='location'&&typeof value==='boolean'){
      if(!value&&target.destroyed)fail('已毁地点不能仅靠开门恢复；须明确修复地点。');target.closed=value;
    } else if (field === 'alive' && kind === 'character' && typeof value === 'boolean') {
      if (!value) killNpc(world, target, context.turnId);
      else resurrectRealityNpc(world, target);
    }
    else fail('属性尚无机械规则：' + field);
  }
}
function transfer(world, op, context) {
  const item = world.items[op.itemId];
  const from = requireEntity(world, op.fromId), to = requireEntity(world, op.toId);
  if (!item || item.destroyed || item.ownerId !== from.id || !from.inventory?.includes(item.id)
    || !Array.isArray(to.inventory) || !to.alive || from.id === to.id) fail('物品转移的所有权或人物无效。');
  if (context.mode !== 'reality') {
    const action = inputAction(context);
    if (from.id !== 'player' || !present(world, to.id) || !actionNamesItem(context,item,action)
      || !action.includes(to.name) || !/给|交|送|赠/u.test(action)) fail('普通物品转移未获本轮真实动作授权。');
  }
  transferOwnedItem(world, op, context.turnId);
}
function relation(world, op, context) {
  if (context.mode !== 'reality') fail('普通关系变化应来自社会认知提案。');
  const from = requireEntity(world, op.fromId), to = requireEntity(world, op.toId);
  if (!['member', 'attachment', 'trust'].includes(op.kind)) fail('关联类型尚无机械结算。');
  const sim = ensureSimulation(world), id = from.id + '|' + op.kind + '|' + to.id;
  const active = op.type !== 'relation.remove';
  sim.relations[id] = { id, fromId: from.id, toId: to.id, kind: op.kind, active,
    weight: Math.max(-1, Math.min(1, Number(op.weight ?? 0.5))), sourceId: context.turnId, minute: world.minute };
  if (op.kind === 'member') {
    if (!world.characters[from.id] || !world.factions[to.id]?.active) fail('成员关系目标无效。');
    const old = world.factions[from.factionId];
    if (old) old.memberIds = old.memberIds.filter(id => id !== from.id);
    from.factionId = active ? to.id : null;
    to.memberIds = [...new Set((to.memberIds || []).filter(id => id !== from.id).concat(active ? [from.id] : []))];
  } else if (op.kind === 'attachment') {
    from.attachments = (from.attachments || []).filter(row => (row.entityId || row) !== to.id);
    if (active) from.attachments.push({ entityId: to.id, sourceId: context.turnId });
  } else {
    from.relationships ||= {};
    from.relationships[to.id] = active ? Math.round(sim.relations[id].weight * 100) : 0;
    const oldPlan=from.currentPlan;
    if(active&&oldPlan?.causeEventId&&oldPlan.targetId===to.id
      &&(oldPlan.type==='avoid'&&sim.relations[id].weight>0||oldPlan.type==='support'&&sim.relations[id].weight<0))from.currentPlan=null;
  }
}
function createQuest(world, op, context) {
  const q = op.quest;
  if (!q?.id || worldEntity(world, q.id) || !clean(q.title, 80)) fail('任务编号或标题无效。');
  validId(q.id);
  const giver = world.characters[q.giverId];
  if (!giver?.alive || !world.locations[q.targetLocationId] || world.locations[q.targetLocationId].destroyed) fail('任务来源或地点无效。');
  if (context.mode !== 'reality' && !present(world, giver.id)) fail('普通委托须由真实在场人物提出。');
  validateConditionReferences(world, q.condition);
  const dependencies = q.requiredCommitmentIds || [];
  if (!Array.isArray(dependencies) || dependencies.length > 8 || dependencies.some(id =>
    world.simulation?.commitments?.[id]?.kind !== 'item-transfer' || world.simulation.commitments[id].toId !== 'player'
    || !['pending', 'fulfilled'].includes(world.simulation.commitments[id].state))) fail('委托引用的必需交付不存在或已失效。');
  if (context.mode !== 'reality' && evaluateCondition(world, q.condition)) fail('新委托不能用当前已满足的无关事实直接领取奖励。');
  effectsValid(q.reward, world);
  if (context.mode !== 'reality') {
    // A gift of money cannot be minted by narration; reserve a real giver budget.
    if (q.reward.some(effect => effect.type !== 'stat.delta' || effect.field !== 'wealth' || effect.magnitude <= 0))
      fail('普通任务奖励必须由委托人真实持有的财物兑现。');
    const budget = q.reward.reduce((sum, effect) => sum + effect.magnitude, 0);
    const reserved = Object.values(world.quests).filter(quest => quest.giverId === giver.id
      && ['active', 'available', 'mutated'].includes(quest.state)).reduce((sum, quest) => sum + Number(quest.reservedReward || 0), 0);
    if (budget + reserved > giver.wealth) fail('委托人无力兑现这些任务奖励。');
  }
  world.quests[q.id] = { id: q.id, title: clean(q.title, 80), summary: clean(q.summary), generated: true,
    originEventId: context.turnId, giverId: giver.id, offerLocationId: giver.locationId, targetId: null, targetLocationId: q.targetLocationId,
    condition: structuredClone(q.condition), rewardEffects: structuredClone(q.reward), state: 'available',
    requiredCommitmentIds: [...new Set(dependencies)],
    participants: [giver.id], primaryGoals: [clean(q.summary || q.title)], optionalGoals: [], hiddenGoals: [],
    deadline: world.minute + Math.max(60, Math.min(365 * 1440, Number(q.durationMinutes) || 1440)),
    rewards: ['委托人的实付奖励'], lostRewards: [], earnedRewards: [], followUpArcs: [], worldConsequences: [], stateHistory: [],
    reservedReward: context.mode === 'reality' ? 0 : q.reward.reduce((sum, x) => sum + x.magnitude, 0),
    createdAt: world.minute, updatedAt: world.minute };
  companionNotification(world, q.id + ':available', '宿主，' + giver.name + '提出了“' + clean(q.title, 80) + '”。接不接由你，完成条件和奖励已经记入命簿。', context.turnId);
}
function social(world, op, context) {
  const npc = world.characters[op.observerId];
  if (!npc || !present(world, npc.id) || op.subjectId !== 'player') fail('社会认知必须有真实听者和主体。');
  const input = String(context.input?.speech || '') + String(context.input?.action || '');
  if (!op.evidence || !input.includes(op.evidence)) fail('社会认知缺少本轮输入证据。');
  if (typeof op.meaning !== 'string' || !op.meaning.trim() || op.meaning.length>80 || /[\u0000-\u001f]/u.test(op.meaning)
    || !Number.isFinite(op.valence) || Math.abs(op.valence) > 1) fail('社会认知类型无效。');
  const sim = ensureSimulation(world);
  const id = context.turnId + ':social:' + npc.id;
  if (sim.beliefs[id]) fail('同一人物反应重复。');
  const delta = Math.round(op.valence * 6);
  npc.relationships ||= {};
  npc.relationships.player = Math.max(-100, Math.min(100, Number(npc.relationships.player || 0) + delta));
  sim.beliefs[id] = { id, holderId: npc.id, eventId: context.turnId, subjectId: 'player',
    mode: 'interpretation', confidence: 0.8, minute: world.minute, appraisal: delta,
    meaning: op.meaning, summary: clean(op.reason || op.evidence) };
  recordCausalEvent(world, { id, actorId: 'player', action: op.meaning, targetIds: [npc.id],
    sourceId: context.turnId, locationId: world.player.locationId, witnessIds: [npc.id],
    summary: npc.name + '对“' + clean(op.evidence, 80) + '”的判断：' + clean(op.reason || op.meaning, 120), impacts: [] });
  if (delta) npc.currentPlan = { id: 'plan:' + id, type: delta < 0 ? 'avoid' : 'support',
    state: 'pending', targetId: 'player', causeEventId: id, confidence: 0.8, createdAt: world.minute };
}
function expectedRealityUpdate(world, text) {
  const expected = planKnownRealityEffect(world, text)?.numericMutation;
  if (expected) {
    const { id, field, operation, value } = expected;
    return { id, field, value: operation === 'delta' ? Number(worldEntity(world, id)?.[field]) + value : value };
  }
  const rename = text.match(/^(?:让|使|令|把|将)\s*(.+?)(?:的名字(?:改为|改成|设为|变成)|改名为|改名叫|更名为)\s*([^，,。；;！!？?\n]+)$/u);
  if (!rename) return null;
  const [, subject, name] = rename;
  const matches = /^(?:我|自己|本人|主角)$/u.test(subject.trim()) ? [world.player]
    : [world.player, ...Object.values(world.characters)].filter(actor => actor.name === subject.trim());
  if (matches.length !== 1) return null;
  const value = name.trim().replace(/^(?:“([^”]+)”|「([^」]+)」|"([^"]+)")$/u, '$1$2$3');
  return value.length <= 60 ? { id:matches[0].id, field:'name', value } : null;
}

function validateExactRealityClause(world, clause, operations) {
  const expected = expectedRealityUpdate(world, realityClauseEffectText(clause.text));
  if (!expected) return;
  const { id, field, value } = expected;
  const [update] = operations;
  if (operations.length !== 1 || update.type !== 'entity.update' || update.targetId !== id
    || Object.keys(update.changes || {}).length !== 1 || update.changes?.[field] !== value)
    fail(`第 ${clause.id} 段的提案与原指令不一致，请按指定对象、字段和值重新生成。`);
}

export function applyWorldPlan(source, plan, context) {
  assertSafeData(plan);
  if (!context?.turnId || !['ordinary', 'reality'].includes(context.mode)) fail('提案缺少回合或执行范围。');
  if (JSON.stringify(plan).length > MAX_WORLD_PLAN_CHARS || !Array.isArray(plan?.operations) || plan.operations.length > MAX_WORLD_PLAN_OPERATIONS)
    fail('提案超出本轮有界预算。');
  if (context.mode === 'reality' && plan.operations.some(op => op.type === 'concept.defer')
    && plan.operations.some(op => op.type !== 'concept.defer'))
    fail('言灵计划仍有未结算部分，必须完整执行或保留整个请求待处理。');
  const world = structuredClone(source);
  context={...context,scopeReferents:resolveAstraPronouns(source,realityInput(context),context.conversationTargetId||source.flags?.conversation?.npcId),scopeEntities:Object.fromEntries([source.player, ...Object.values(source.characters),
    ...Object.values(source.factions), ...Object.values(source.locations), ...Object.values(source.items)]
    .map(entity => [entity.id, { id: entity.id, name: entity.name }])),actionItems:Object.values(source.items).map(item=>({id:item.id,name:item.name,
    ownerId:item.ownerId,destroyed:item.destroyed}))};
  let sim = ensureSimulation(world);
  if (sim.transactions[context.turnId]) return { world, events: [] };
  const eventStart = new Set(Object.keys(sim.events));
  const consumed = new Set();
  const changedOperations = [];
  const clauseAt = new Map((context.realityClauses || []).map((clause, index) =>
    [plan.coverage[index].operationIndexes[0], { clause, indexes:plan.coverage[index].operationIndexes }]));
  for (const [index, op] of plan.operations.entries()) {
    const covered = clauseAt.get(index);
    if (covered) validateExactRealityClause(world, covered.clause, covered.indexes.map(i => plan.operations[i]));
    const beforeTarget = op.type === 'entity.update' ? JSON.stringify(worldEntity(world, op.targetId)) : null;
    sim = ensureSimulation(world);
    authorizeScope(world, op, context);
    if (op.condition&&(context.mode!=='reality'||/如果|只在|只有|每当|一旦|当.+(?:时|才)/u.test(realityInput(context)))) {
      validateConditionReferences(world, op.condition);
      if (!evaluateCondition(world, op.condition)) fail('操作前置条件尚未满足。');
    }
    switch (op.type) {
      case 'experience.record':recordRealityExperience(world,op,context,changedOperations.length);break;
      case 'story.propose':proposeStory(world,op.thread,context);break;
      case 'story.respond':respondStory(world,op,context);break;
      case 'entity.create': createEntity(world, op, context); break;
      case 'entity.update': updateEntity(world, op, context); break;
      case 'resource.transfer': transfer(world, op, context); break;
      case 'commitment.offer': offerCommitment(world, op, context); break;
      case 'commitment.respond': respondCommitment(world, op, context); break;
      case 'relation.upsert': case 'relation.remove': relation(world, op, context); break;
      case 'quest.create': createQuest(world, op, context); break;
      case 'quest.respond': respondQuestArc(world, op, context); break;
      case 'social.observe': social(world, op, context); break;
      case 'combat.exchange': {
        const action=inputAction(context);
        if(context.mode!=='ordinary'||context.settledAction==='attack'||consumed.has('combat'))fail('战斗已结算或不属于普通动作，不能重复执行。');
        if(!action||isSpeculativeInput(action)||!op.evidence||!action.includes(op.evidence))fail('战斗须依据本轮真实动作，发言、假设或转述不能发起攻击。');
        if(!['physical','spell','self_destruct'].includes(op.mode))fail('战斗方式无效。');
        if(Object.keys(op).some(key=>!['type','targetId','mode','nonlethal','techniqueName','evidence'].includes(key)))fail('AI只能解释攻击方式，不能指定伤害、命中或胜负。');
        const target=world.characters[op.targetId];
        if(!target||!present(world,target.id))fail('战斗对象必须真实在场。');
        if(!action.includes(target.name)&&context.conversationTargetId!==target.id)fail('攻击对象不明确，不能替玩家挑选目标。');
        consumed.add('combat');resolveCombatExchange(world,{actorId:target.id,mode:op.mode,nonlethal:op.nonlethal===true,techniqueName:op.techniqueName},context.turnId);break;
      }
      case 'effect.apply': {
        if (consumed.has(op.itemId) || context.settledAction === 'use_generated_item'
          && (!context.settledItemId || context.settledItemId === op.itemId)) fail('这件物品的本轮使用已经结算，不能重复消费。');
        consumed.add(op.itemId);
        const item = world.items[op.itemId];
        if (context.mode !== 'reality' && (!item || !actionNamesItem(context,item,inputAction(context))
          || !/用|服|吞|吃/u.test(inputAction(context)))) fail('物品使用未获动作授权。');
        const used = consumeGeneratedItem(world, op.itemId, { turnId: context.turnId });
        Object.assign(world, used.world); break;
      }
      case 'rule.upsert': {
        if (context.mode !== 'reality') fail('世界规则改写需要明确的言出法随。');
        if (context.enforceScope && !worldScope(realityInput(context)))
          fail('个人言灵不能暗中改写整个世界规则。');
        const rule = op.rule;
        if (!rule?.id || !rule.trigger || !clean(rule.trigger, 60)) fail('规则缺少事件触发条件。');
        validId(rule.id);
        validateConditionReferences(world, rule.condition, ['actor', 'target']); effectsValid(rule.effects, world);
        world.simulation.rules[rule.id] = { ...structuredClone(rule), version: Number(world.simulation.rules[rule.id]?.version || 0) + 1,
          sourceId: context.turnId, minute: world.minute };
        break;
      }
      case 'concept.defer':
        if (!clean(op.description)) fail('待解释概念缺少说明。');
        sim.commitments[context.turnId] = { id: context.turnId, state: 'unresolved',
          description: clean(op.description), reason: clean(op.reason), minute: world.minute };
        companionNotification(world, 'deferred:' + context.turnId, '宿主，这个改写还没有可验证的规则，暂未生效：' + clean(op.reason || op.description), context.turnId);
        break;
      default: fail('未知世界操作：' + op.type);
    }
    if (op.type !== 'entity.update' || beforeTarget !== JSON.stringify(worldEntity(world, op.targetId))) changedOperations.push(op);
  }
  reconcileStories(world);
  captureWorldChanges(source, world, { ...context, action: context.mode === 'reality' ? 'rewrite' : 'change' });
  let settledCost=0;
  if (context.mode === 'reality') {
    const costs = { 'experience.record':2,'entity.create': 24, 'entity.update': 8, 'relation.upsert': 6, 'relation.remove': 6,
      'rule.upsert': 30, 'quest.create': 12, 'resource.transfer': 4, 'effect.apply': 4 };
    const charged=new Set();
    const cost = changedOperations.reduce((sum, op) => {
      if(op.type!=='entity.update')return sum+(costs[op.type]||0);
      if(charged.has(op.targetId))return sum;
      charged.add(op.targetId);
      const before=worldEntity(source,op.targetId)||{},after=worldEntity(world,op.targetId);
      const fields=new Set(changedOperations.filter(row=>row.type==='entity.update'&&row.targetId===op.targetId).flatMap(row=>Object.keys(row.changes)));
      for(const field of fields){
        if(JSON.stringify(before[field])===JSON.stringify(after[field]))continue;
        if(typeof before[field]==='number'&&typeof after[field]==='number')sum+=8+Math.ceil(Math.log10(1+Math.abs(after[field]-before[field])))*3;
        else sum+=field==='alive'?(after[field]?45:30):field==='cultivation'?40:8;
      }
      return sum;
    }, 0);
    settledCost=cost;
    if (cost) {
      world.flags.causalDebt = Number(world.flags.causalDebt || 0) + cost;
      const protectsHealth=changedOperations.some(op=>op.type==='entity.update'&&op.targetId==='player'
        &&Object.keys(op.changes).some(key=>['health','maxHealth','alive','physicalCondition'].includes(key)));
      if (!world.player.invincible&&!protectsHealth) world.player.health = Math.max(0, world.player.health - Math.min(40, Math.ceil(cost / 3)));
      companionNotification(world, 'cost:' + context.turnId, '成了。这次改写牵动的因果，我会替你记着。', context.turnId);
    }
  }
  reconcileQuestArcs(world); checkTerminalWorld(world);
  world.simulation.transactions[context.turnId] = { id: context.turnId, minute: world.minute, mode:context.mode, cost:settledCost, operations: plan.operations.length };
  return { world, events: Object.values(world.simulation.events).filter(event => !eventStart.has(event.id)) };
}

export function settleWorldRules(world, events) {
  if (world.terminal?.ended) return world;
  reconcileQuestArcs(world);
  const sim = ensureSimulation(world);
  sim.pendingRuleEffects ||= [];
  let budget = 64;
  const jobs = [...sim.pendingRuleEffects];
  const queued = new Set(jobs.map(job => job.key));
  const dispatch = [...new Map([...events,...Object.values(sim.events).filter(event=>event.rulePending)].map(event=>[event.id,event])).values()];
  for (const rule of Object.values(sim.rules)) for (const event of dispatch) {
    const key = 'rule:' + rule.id + ':' + rule.version + ':' + event.id;
    if (queued.has(key) || world.simulation.transactions[key] || event.action !== rule.trigger) continue;
    queued.add(key); jobs.push({ key, ruleId: rule.id, ruleVersion: rule.version, event: structuredClone(event) });
  }
  for(const event of dispatch)if(sim.events[event.id])sim.events[event.id].rulePending=false;
  world.simulation.pendingRuleEffects = [];
  for (const job of jobs) {
    const rule = world.simulation.rules[job.ruleId], event = job.event, key = job.key;
    if (!rule || rule.version !== job.ruleVersion || world.simulation.transactions[key]) continue;
    if (budget <= 0) { world.simulation.pendingRuleEffects.push(job); continue; }
    if (!evaluateCondition(world, rule.condition, { actor: event.actorId, target: event.targetIds?.[0] })) continue;
    // Validate/apply each rule as a unit, so a bad legacy rule cannot leak partial effects.
    const draft = structuredClone(world);
    try {
      for (const effect of rule.effects) resolveStructuredEffect(draft, effect);
      draft.simulation.transactions[key] = { id: key, sourceId: event.id, minute: world.minute };
      Object.assign(world, draft); budget--;
    } catch (error) { companionNotification(world, 'rule-error:' + key, '一条世界规则暂无法结算：' + clean(error.message), event.id); }
  }
  for (const quest of Object.values(world.quests).filter(q => q.generated && q.condition && q.state === 'active')) {
    if ((quest.requiredCommitmentIds || []).some(id => world.simulation?.commitments?.[id]?.state !== 'fulfilled')) continue;
    if (budget-- <= 0 || !evaluateCondition(world, quest.condition)) continue;
    const giver = world.characters[quest.giverId];
    const reserved = Number(quest.reservedReward || 0);
    if (reserved && (!giver?.alive || giver.wealth < reserved)) continue;
    if (reserved && quest.rewardEffects.some(effect=>effect.condition&&!evaluateCondition(world,effect.condition))) {
      quest.rewardPending=true;continue;
    }
    const draft = structuredClone(world), next = draft.quests[quest.id];
    const beforeWealth=draft.player.wealth;
    for (const effect of quest.rewardEffects) resolveStructuredEffect(draft, effect);
    if (reserved && draft.player.wealth-beforeWealth!==reserved) {quest.rewardPending=true;continue;}
    if (reserved) draft.characters[quest.giverId].wealth -= reserved;
    next.rewardPending=false;
    next.state = 'completed'; next.updatedAt = world.minute;
    next.earnedRewards = [...next.rewards];
    next.stateHistory ||= [];
    next.stateHistory.push({ minute: world.minute, from: quest.state, to: 'completed', cause: 'reward settled' });
    const id = `${quest.id}:completed`;
    const summary = `${quest.title}完成，奖励已经兑现。`;
    const locationId = draft.player.locationId;
    const witnessIds = present(draft, quest.giverId) ? [quest.giverId] : [];
    draft.history.push({ id, minute: world.minute, type: 'quest_state', questId: quest.id,
      locationId, actors: ['player', quest.giverId].filter(Boolean), summary, playerWitnessed: true, major: true });
    recordCausalEvent(draft, { id, actorId: quest.giverId || 'world:quests', targetIds: [quest.id, 'player'],
      action: 'quest_completed', locationId, summary, sourceId: quest.id, witnessIds, spreadReports: false });
    companionNotification(draft, quest.id + ':completed', '宿主，' + quest.title + '已经办成，奖励也记到账上了。', quest.id);
    Object.assign(world, draft);
  }
  checkTerminalWorld(world);
  return world;
}
