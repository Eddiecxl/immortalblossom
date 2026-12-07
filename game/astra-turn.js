import { migrateGameState } from './game-state.js';
import { parseNarration,parseWorldPlanProposal } from './ai-client.js';
import { normalizePlayerTurnInput, serializePlayerTurn, injectExactPlayerSpeech, stripExactPlayerSpeechEcho,
  hasInventedPlayerDialogue, realityStatementForTurn, validateRealityInputLength, readExactPlayerTurnInput,
  validateExactPlayerInput, exactPlayerBlocks, playerInputExcerpt } from './player-turn.js';
import { advanceAstraWorld } from './astra-scheduler.js';
import { compileAstraContext } from './astra-context.js';
import { validateAstraNarration,preparePlayableNarration } from './astra-validator.js';
import { applyRealityMutation, planKnownRealityEffect, planRealityMutation } from './astra-reality.js';
import { checkTerminalWorld } from './astra-terminal.js';
import { reconcileQuestArcs, acceptQuestArc } from './astra-quests.js';
import { ITEM_TEMPLATES } from './astra-content.js';
import { summarizeWorldTurn } from './turn-summary.js';
import { directAstraScene } from './astra-director.js';
import { consumeGeneratedItem } from './astra-effects.js';
import { resolveAstraConversation, validateAstraConversation, fallbackAstraConversation, conversationEvidence } from './astra-interaction.js';
import { buildAstraLocalMessages } from './astra-local-prompt.js';
import { compactNarrativePacket } from './astra-narrative-budget.js';
import { sceneAffordances } from './astra-affordances.js';
import { worldPlanPrompt } from './astra-plan-prompt.js';
import { applyWorldPlan, MAX_WORLD_PLAN_CHARS, MAX_WORLD_PLAN_OPERATIONS, settleWorldRules } from './astra-operations.js';
import { ensureSimulation, captureWorldChanges, propagateCausality, assessIntent, companionNotification, isSpeculativeInput } from './astra-causality.js';
import {NARRATIVE_STYLE_RULES,injuryNotice,realityOutcomeText} from './astra-narrative-style.js';
import { assertRealityPlanCoverage, realityClauseEffectText, realityPlanClauses } from './astra-reality-intent.js';
import {selectAstraHandoff} from './astra-handoff.js';
import {beginPlayerSceneTurn,rememberPlayerScene,reconcilePlayerScene,ensureSceneResident} from './astra-player-scene.js';
import {describeSceneImpact,conciseEngineAftermath} from './astra-scene-impact.js';
import {narrateSettledScene} from './astra-settled-scene.js';
import {parseCombatAction,resolveCombatExchange} from './astra-combat.js';
import {parseTrainingAction,settleTraining} from './astra-training.js';
import {useAstraInventory,parseInventoryCommand} from './astra-inventory.js';
import {reconcileMainStory} from './astra-main-story.js';
import {dialogueFrame,DIALOGUE_PROMPT,DIALOGUE_OPERATIONS} from './astra-dialogue.js';
import {reconcileStories,settleExplicitStoryReply} from './astra-story.js';
import {realityAuthorMessages} from './astra-reality-prompt.js';
import {pendingAftermath} from './astra-aftermath.js';
import {compileLocalInteraction} from './astra-local-interaction.js';
import {rememberSceneChoices,SCENE_CHOICES_PROMPT} from './astra-choices.js';
import { settleOpenAction } from './astra-open-action.js';
import { settleOpenRealityLaw } from './astra-open-law.js';
import { GAMEPLAY_AUTHOR_TIMEOUT_MS } from './beta4/request-gate.js';

const clean = (value, max = 2000) => String(value ?? '').replace(/[\u0000-\u001f]/gu, ' ').trim().slice(0, max);
let localModelNamePromise;
async function localModelName(settings) {
  if (settings?.localModelName) return String(settings.localModelName);
  if (!localModelNamePromise) localModelNamePromise = (async () => {
    if (globalThis.lxNative && typeof globalThis.nativeAction === 'function') {
      try { return String((await globalThis.nativeAction('model-status'))?.active || ''); } catch {}
    }
    try { return globalThis.localStorage?.getItem('luoxian_active_local_model') || ''; } catch { return ''; }
  })();
  return localModelNamePromise;
}
const itemNames = Object.fromEntries(ITEM_TEMPLATES.map(item => [item.id, item.name]));
const periodAt = minute => minute < 360 ? '夜晚' : minute < 600 ? '清晨' : minute < 1020 ? '白昼' : minute < 1200 ? '黄昏' : '夜晚';
const questVerbs = {
  'deliver-medicine': /交付|送药|送去/u, 'find-traveler': /找到|救出|寻回/u,
  'escort-caravan': /护送|送达/u, 'repair-bridge': /修好|修复|修桥/u,
  'collect-debt': /还债|收债|结清/u, 'investigate-fire': /查明|调查/u,
  'gather-herbs': /采集|交付草药/u, 'protect-farm': /守住|保护/u,
  'trace-bandits': /追查|找到山匪/u, 'recover-heirloom': /找回|交还/u,
  'mediate-wedding': /调解|和解/u, 'pass-exam': /通过考试|考中/u,
  'map-ruin': /绘制|绘好地图/u, 'guard-seal': /守住封印|修补封印/u,
  'find-miner': /救出矿工|找到矿工/u, 'test-roots': /检测灵根|测试灵根/u,
  'sect-entry': /通过试选|入宗/u, 'protect-disciple': /保护弟子|救下弟子/u,
  'recover-treasury': /找回宝库|追回财物/u, 'negotiate-truce': /促成停战|缔结和约/u,
  'evacuate-city': /疏散|撤离百姓/u, 'treat-plague': /治疗瘟疫|救治病人/u,
  'expose-traitor': /揭发叛徒|查出叛徒/u, 'track-beast': /追踪灵兽|找到灵兽/u,
  'carry-warning': /送达警报|传达警告/u
};

function mechanicalAction(world, input, narrativePolicy, exactInput=false) {
  const statement = realityStatementForTurn(input);
  if (statement) return { type: 'reality', statement };
  if (exactInput && input.action.length > 1800) return {type:'speech',minutes:input.speech?5:10};
  const action = clean(input.action, 1800);
  if (action && (isSpeculativeInput(action) || /[‘'『《]/u.test(action)))
    return { type: 'speech', minutes: 5 };
  // Referring to, quoting or declining the power does not execute its embedded verbs.
  if (action.includes('言出法随')) return { type: 'speech', minutes: 5 };
  let combat;
  try{combat=parseCombatAction(world,action);}catch(error){
    if(narrativePolicy!=='playable')throw error;
    return {type:'speech',minutes:1,attempt:{kind:'combat',executed:false,reason:error.message}};
  }
  if(combat)return {type:'attack',...combat,minutes:1};
  const training=parseTrainingAction(world,action);if(training)return training;
  const inventory=parseInventoryCommand(world,action);
  if(inventory)return {type:'use_inventory',itemId:inventory.itemId,operation:inventory.action,minutes:2};
  if (/(?:服下|服用|吃下|吞下|使用)/u.test(action)) {
    const item = Object.values(world.items || {}).find(entry => entry.generated && !entry.destroyed
      && entry.ownerId === world.player.id && action.includes(entry.name));
    if (item) return { type: 'use_generated_item', itemId: item.id, minutes: 2 };
  }
  if (/(?:等待|休息|睡|闭关)/u.test(action)) {
    const match = action.match(/(\d+)\s*(分钟|小时|天|日)/u);
    const unit = match?.[2];
    const maximum = unit === '分钟' ? 365*1440 : unit === '小时' ? 365*24 : 365;
    const amount = match ? Math.min(maximum, Math.max(1, Number(match[1]))) : 1;
    return { type: 'wait', minutes: unit === '天' || unit === '日' ? amount * 1440 : unit === '小时' ? amount * 60 : unit === '分钟' ? amount : 60 };
  }
  if (/(?:前往|去往|前去|走向|赶往|旅行|出发|前往)/u.test(action)) {
    if(world.player.travel){if(narrativePolicy==='playable')return {type:'speech',minutes:5,attempt:{kind:'movement',executed:false,reason:'玩家仍在实际旅途中，不能从出发地再次起程。'}};throw new Error('当前仍在旅途中；请继续赶路或等待抵达，不能从原地再次出发。');}
    const possibilities = world.edges.filter(edge => edge.from === world.player.locationId && !edge.closed && !world.locations[edge.to]?.destroyed);
    const edge = possibilities.find(candidate => action.includes(world.locations[candidate.to]?.name));
    if (edge) return { type: 'travel', destinationId: edge.to, minutes: 5 };
    if (action&&narrativePolicy!=='playable') throw new Error('目的地不在当前可通行道路上；请先查看地图。');
  }
  if (/(?:接取|接受|承接)/u.test(action)) {
    if(world.player.travel)throw new Error('当前仍在旅途中，不能向出发地或目的地的人接取任务。');
    const quest = Object.values(world.quests || {}).find(entry => entry.state === 'available'
      && (entry.offerLocationId || world.characters[entry.giverId]?.locationId || entry.targetLocationId) === world.player.locationId
      && (action.includes(entry.title) || action.includes(entry.id) || /委托|任务/u.test(action)));
    if (quest) return { type: 'accept_quest', questId: quest.id, minutes: 5 };
  }
  const quest = Object.values(world.quests || {}).find(entry => ['active','mutated'].includes(entry.state)
    && entry.targetLocationId === world.player.locationId
    && questVerbs[entry.templateId?.split(':')[1]]?.test(action));
  if (quest) {if(world.player.travel)throw new Error('当前仍在旅途中，尚不能在任务地点开展行动。');return { type: 'quest_work', questId: quest.id, minutes: 90 };}
  return { type: 'speech', minutes: input.speech ? 5 : 10 };
}

export function canResolveAstraTurnLocally(state,input){
 if(!state?.astraWorld)return false;
 try{const action=mechanicalAction(state.astraWorld,normalizePlayerTurnInput(input));
  if(action.type==='reality')return !validateRealityInputLength(action.statement)
    && Boolean(localRealityPlan(state.astraWorld,action.statement,realityPlanClauses(action.statement)));
  return ['attack','train','use_inventory','wait','travel'].includes(action.type)&&(!input.speech||['attack','train','use_inventory'].includes(action.type));
 }catch{return false;}
}
function localRealityPlan(world,statement,clauses){
  const localStatement = statement.replace(/[？?]+$/u, '');
  const interaction = compileLocalInteraction(world,localStatement);
  if(interaction && interaction.operations.length <= MAX_WORLD_PLAN_OPERATIONS
    && JSON.stringify({operations:interaction.operations}).length <= MAX_WORLD_PLAN_CHARS)
    return interaction;
  const plan = planRealityMutation(world,localStatement);
  if (plan.type === 'compound' || !clauses.length && !['kill_npc','resurrect_npc','numeric_mutation'].includes(plan.type))
    return plan;
  return planKnownRealityEffect(world,localStatement.replace(/^言出法随：/u,'').replace(/[，,。；;！!\s]+$/u,''));
}

function blockedAttempt(action, error) {
  if (error?.constructor !== Error) throw error;
  return { kind:action, executed:false, reason:error.message };
}

function applyKnownPartsOfOpenLaw(world, statement, clauses, turnId) {
  // A clause inside a wider conditional is not an unconditional typed operation.
  if (clauses.length < 2 || /如果|假如|除非|只要|只有|只在|每当|一旦|当.+(?:时|才)/u.test(statement))
    return {world, knownEffectCount:0};
  const id = `${turnId}:known-law`;
  const effects = clauses.flatMap(clause => {
    const plan = planKnownRealityEffect(world, realityClauseEffectText(clause.text));
    return plan ? [{ ...plan, id:`${id}:${clause.id}` }] : [];
  });
  if (!effects.length) return {world, knownEffectCount:0};
  try {
    return { world:applyRealityMutation(world,{type:'compound',id,request:statement,effects}), knownEffectCount:effects.length };
  } catch (error) {
    if (error?.constructor !== Error) throw error;
    return {world, knownEffectCount:0};
  }
}
function settledRealityBlocks(before,after){
 const experiences=Object.values(after.simulation?.experiences||{}).filter(e=>!before.simulation?.experiences?.[e.id]);
 if(experiences.length)return experiences.map(e=>({type:'narr',text:e.description.startsWith(after.player.name)?'我'+e.description.slice(after.player.name.length):e.description}));
 const blocks=conciseEngineAftermath(before,after,{actionType:'reality'});
 const created=Object.values(after.items).filter(item=>!before.items[item.id]&&item.ownerId===after.player.id&&!item.destroyed);
 if(created.length)blocks.push({type:'narr',text:`${created.map(item=>item.name).join('、')}已经出现在我的行囊里，可以打开行囊查看和使用。`});
 return blocks.length?blocks:[{type:'narr',text:'敕令落定，所指的变化已成为此世的事实。眼前的人与事，将从这份改变继续。'}];
}

function privateCompanionBeat(before,world,impact,turnId) {
  if (!impact || !world.player.alive || world.terminal?.ended) return null;
  let text;
  if (impact.beforeRealm?.id !== impact.afterRealm?.id && impact.afterRealm?.name)
    text = `这回确实踏进${impact.afterRealm.name}了。我感觉得到，你体内运气的路子已经变了。`;
  else if (impact.kinds?.includes('teleport') && impact.destination)
    text = `落脚了。这里是${impact.destination.name}，我跟过来了。`;
  else if (!before.player.invincible && world.player.invincible)
    text = '我感觉到那道护身法则落下了。以后你真挨了重的，我会留意它怎么护住你。';
  return text ? {type:'sys',text,sourceId:turnId} : null;
}
function settleOrdinaryAction(world, action, turnId) {
  if (action.type === 'accept_quest') acceptQuestArc(world, action.questId);
  if (action.type === 'quest_work') {
    const quest = world.quests[action.questId];
    const family = quest.templateId.split(':')[1];
    if (['deliver-medicine','gather-herbs','recover-heirloom'].includes(family)) {
      const itemId = world.player.inventory.find(id => {
        const item = world.items[id];
        return item && !item.destroyed && (family === 'recover-heirloom'
          ? /heirloom|jade|family-letter/u.test(item.templateId)
          : /herb|medicine|pill|elixir/u.test(item.templateId));
      });
      if (!itemId) throw new Error('完成委托所需物品尚不在行囊中。');
      const item = world.items[itemId];
      item.quantity -= 1;
      if (item.quantity <= 0) { item.destroyed = true; world.player.inventory = world.player.inventory.filter(id => id !== itemId); }
      item.transferHistory.push({ minute: world.minute, from: world.player.id, to: quest.giverId || 'quest', source: quest.id });
    }
    reconcileQuestArcs(world, { type: 'complete', questId: quest.id });
  }
  if (action.type === 'attack') resolveCombatExchange(world,action,turnId);
  checkTerminalWorld(world);
}

function recordHeardSpeech(world, speech, targetId = null, sourceId = null) {
  const spoken = clean(speech, sourceId ? 48000 : 1200);
  if (!spoken) return;
  const present = Object.values(world.characters || {}).filter(npc => !world.player.travel && npc.alive && !npc.travel && npc.locationId === world.player.locationId);
  const addressed = present.filter(npc => spoken.includes(npc.name));
  const focus = present.find(npc => npc.id === targetId);
  const witnesses = addressed.length ? addressed : focus
    ? [focus, ...present.filter(npc => npc.id !== focus.id).slice(0, 4)] : present.slice(0, 5);
  const excerpt = spoken.length <= 120 ? spoken : sourceId ? spoken.slice(0,64)+'…'+spoken.slice(-55) : spoken.slice(0,120);
  for (const npc of witnesses) {
    npc.memories ||= [];
    const id = `memory:heard:${world.minute}:${world.history.length}:${npc.id}`;
    npc.memories.push({ id, minute: world.minute, locationId: world.player.locationId,
      summary: `玩家说过：“${excerpt}”`, source: 'player-speech', ...(sourceId ? {sourceId} : {}) });
    npc.memories = npc.memories.slice(-40);
    npc.knowledge ||= [];
    npc.knowledge.push(id);
    npc.knowledge = [...new Set(npc.knowledge)].slice(-80);
    npc.relationships ||= {};
    // Hearing words is not an appraisal: negation, sarcasm and context belong
    // to the AI's grounded social.observe, which settles relationship once.
  }
  world.history.push({ id: `speech:${world.minute}:${world.history.length}`, type: 'player_speech',
    minute: world.minute, locationId: world.player.locationId, actors: witnesses.map(npc => npc.id),
    summary: `玩家在场说话；${witnesses.length}人听见。`, playerWitnessed: true, ...(sourceId ? {sourceId} : {}) });
}

export function projectAstraWorld(source, world,{advanceTurn=true}={}) {
  const state = structuredClone(source);
  state.astraWorld = world;
  state.player.name = world.player.name;
  const location = world.locations[world.player.locationId];
  state.story.day = Math.floor(world.minute / 1440) + 1;
  state.story.minuteOfDay = world.minute % 1440;
  state.story.period = periodAt(state.story.minuteOfDay);
  state.story.location = world.player.travel ? sceneAffordances(world).locationName : location?.name || state.story.location;
  state.story.flags.playerDead = !world.player.alive || world.terminal?.ended;
  state.player.hp = Math.max(0, Math.floor(world.player.health));
  state.player.maxHp = Math.max(1, Math.floor(world.player.maxHealth));
  state.player.gold = Math.max(0, Math.floor(world.player.wealth));
  state.player.mp = Number.isFinite(world.player.spirit)?world.player.spirit:state.player.mp;
  state.player.maxMp = world.player.maxSpirit||state.player.maxMp;
  const majorRealmLevels = { none: 0, qi_refining: 1, foundation: 10, golden_core: 14,
    nascent_soul: 17, spirit_transformation: 19, void_refining: 20, integration: 21, tribulation: 22 };
  state.player.realm = majorRealmLevels[world.player.cultivation?.realm] ?? state.player.realm;
  state.worldState.sceneLabel = state.story.location;
  state.worldState.presentActorIds = Object.values(world.characters).filter(npc => !world.player.travel && npc.alive && !npc.travel && npc.locationId === world.player.locationId).map(npc => npc.id);
  state.codex.locations = [...new Set([...(state.codex.locations || []), ...(world.flags.visitedLocations || []).map(id => world.locations[id]?.name).filter(Boolean)])].slice(-100);
  state.codex.characters = [...new Set([...(state.codex.characters || []), ...Object.values(world.characters).filter(npc => npc.metPlayer).map(npc => npc.name)])].slice(-100);
  state.inventory.items = {};
  for (const itemId of world.player.inventory || []) {
    const instance = world.items[itemId];
    if (!instance || instance.destroyed || instance.ownerId !== world.player.id) continue;
    const name = instance.name || itemNames[instance.templateId] || instance.templateId;
    state.inventory.items[name] = (state.inventory.items[name] || 0) + Number(instance.quantity || 1);
  }
  state.quests.active = Object.values(world.quests || {}).filter(quest => ['active','mutated'].includes(quest.state))
    .map(quest => ({ id: quest.id, progress: 0, target: 1 }));
  if(advanceTurn){state.stats.turns += 1;state.memory.turnCount += 1;}
  return state;
}

function asError(error, input, transactionId, state) {
  return { ok: false, error: clean(error?.message || error || '回合失败。', 600),
    ...(Array.isArray(error?.details)?{diagnostics:{validationErrors:error.details}}:{}),
    code: error?.code || 'ASTRA_TURN_FAILED', retryAfterMs: error?.retryAfterMs || 0,
    terminalJob: Boolean(error?.terminalJob), status: error?.status,
    retry: { input, transactionId }, state };
}

export async function runAstraWorldTurn({ source, input, settings = {}, transactionId, signal, onProgress = () => {},
  aiClient, transcriptStore, stateStore, now = () => Date.now() }) {
  const exactInput = settings.exactPlayerInput === true;
  const original = exactInput ? readExactPlayerTurnInput(input) : normalizePlayerTurnInput(input);
  const turnInput = exactInput ? normalizePlayerTurnInput(original,{preserveLength:true}) : original;
  const rawInput = serializePlayerTurn(original,{exact:exactInput});
  const txId = clean(transactionId || globalThis.crypto?.randomUUID?.() || `turn-${Date.now()}`, 100);
  const mode = source?.mode === 'v13' ? 'v13' : 'ai';
  const openInput = settings.openInputOutcomes === true;
  let state = source;
  try {
    const inputError = exactInput && validateExactPlayerInput(original);
    if (inputError) throw Object.assign(new Error(inputError),{code:'PLAYER_INPUT_TOO_LONG'});
    if (signal?.aborted) throw new Error('本回合已取消。');
    state = migrateGameState(source, mode);
    if (state.transactionJournal) {
      const savedTurn = state.transactionJournal.turn;
      if (!stateStore?.recoverPendingTurn) throw new Error('上一回合待恢复，请重新读取自动存档。');
      state = await stateStore.recoverPendingTurn(mode, state, transcriptStore);
      if ((savedTurn.reality || openInput) && savedTurn.id === txId && savedTurn.userText === rawInput)
        return { ok:true, state, blocks:savedTurn.blocks, turn:savedTurn, recovered:true };
    }
    let action;
    try { action = mechanicalAction(state.astraWorld, turnInput,settings.narrativePolicy,exactInput); }
    catch (error) {
      if (!openInput || !turnInput.action) throw error;
      action = {type:'speech',minutes:1,attempt:blockedAttempt('action',error)};
    }
    const reality = action.type === 'reality';
    const lengthError = reality && validateRealityInputLength(action.statement);
    if (lengthError && (!exactInput || !openInput)) throw Object.assign(new Error(lengthError), { code: 'REALITY_INPUT_TOO_LONG' });
    const clauses = reality ? realityPlanClauses(action.statement) : [];
    const recent = await transcriptStore.recentTurns(state.journeyId, 6);
    const existing = (reality || openInput) && recent.find(turn => turn.id === txId && turn.userText === rawInput);
    if (existing) return { ok:true, state, blocks:existing.blocks, turn:existing, recovered:true };
    if (state.astraWorld.terminal?.ended || !state.astraWorld.player.alive) throw new Error('此世已经终结。');
    const previousCausalIds = new Set(Object.keys(state.astraWorld.simulation?.events || {}));
    if(settings.fastDialogue&&action.type==='speech'&&turnInput.speech&&!turnInput.action)action.minutes=1;
    let knownRealityPlan = null;
    let localRealityWorld;
    const oversizedPlan = reality && clauses.length > MAX_WORLD_PLAN_OPERATIONS;
    if (reality) {
      try { knownRealityPlan = localRealityPlan(state.astraWorld,action.statement,clauses); } catch { /* Let the author interpret unsupported commands. */ }
      if (knownRealityPlan) {
        const plan = knownRealityPlan;
        try {
          localRealityWorld = plan.type==='interaction'
            ? applyWorldPlan(state.astraWorld,{operations:plan.operations},{turnId:txId,mode:'reality',input:turnInput,realityStatement:action.statement,enforceScope:true,timedInteraction:true}).world
            : applyRealityMutation(state.astraWorld, plan);
        } catch (error) {
          if (!openInput || error?.constructor !== Error) throw error;
          knownRealityPlan = null;
        }
      }
      if (!knownRealityPlan) action.minutes = 1;
      if (!openInput && !knownRealityPlan && oversizedPlan)
        throw Object.assign(new Error(`这道敕令包含超过 ${MAX_WORLD_PLAN_OPERATIONS} 段要求。请缩小单次敕令的范围后再发动。`), { code: 'AI_REALITY_PLAN_PENDING' });
    }
    let world, events, narration;
    let engineConversation = false, settledAuthored = false;
    const mechanicalRpg=['attack','train','use_inventory'].includes(action.type);
    const engineAction=mechanicalRpg||!turnInput.speech&&['wait','travel'].includes(action.type);
    let mechanicResult=null;
    let degradation = null;
    if (knownRealityPlan) {
      const plan = knownRealityPlan;
      world = localRealityWorld;
      beginPlayerSceneTurn(world,turnInput,{turnId:txId});
      captureWorldChanges(state.astraWorld, world, { turnId: txId, action: 'rewrite' });
      ({ world, events } = advanceAstraWorld(world, Math.max(1,Math.ceil(plan.elapsedMinutes||1))));
      settleWorldRules(world, Object.values(ensureSimulation(world).events).filter(event => !previousCausalIds.has(event.id)));
      const outcome = world.history.find(entry => entry.id === plan.id);
      narration = { blocks:plan.type==='interaction'?settledRealityBlocks(state.astraWorld,world):[{ type: 'narr', text: realityOutcomeText(plan,outcome,world) }] };
    } else if(mechanicalRpg){
      let draft=structuredClone(state.astraWorld);
      beginPlayerSceneTurn(draft,turnInput,{turnId:txId});recordHeardSpeech(draft,turnInput.speech,null,exactInput?txId:null);
      const beforeAttempt = openInput ? structuredClone(draft) : null;
      try {
        if(action.type==='use_inventory'){
          const used=useAstraInventory(draft,{itemId:action.itemId,action:action.operation},{turnId:txId});draft=used.world;mechanicResult=used;
        }else if(action.type==='attack')mechanicResult=resolveCombatExchange(draft,action,txId);
        // Training follows elapsed world time; combat and item ownership are checked at action start.
        if(openInput&&action.type==='train'&&draft.player.travel)throw new Error('仍在旅途中，需先停驻才能修炼。');
        const settled=advanceAstraWorld(draft,action.minutes,{type:'speech'});world=settled.world;events=settled.events;
        if(action.type==='train')mechanicResult=settleTraining(world,action,txId);
        narration={blocks:[{type:'narr',text:mechanicResult.summary}]};
      } catch (error) {
        if (!openInput) throw error;
        action.attempt = blockedAttempt(action.type,error);
        const settled=advanceAstraWorld(beforeAttempt,1,{type:'speech'});world=settled.world;events=settled.events;
        const conversation=resolveAstraConversation(state.astraWorld,turnInput.speech||turnInput.action,recent);
        narration={blocks:settleOpenAction(world,state.astraWorld,{input:turnInput,action,conversation,turnId:txId})};
        degradation={degraded:true,code:'ENGINE_OPEN_INPUT',reasons:[]};
      }
      captureWorldChanges(state.astraWorld,world,{turnId:txId,action:action.type});
    } else if(engineAction) {
      const settled=advanceAstraWorld(state.astraWorld,action.minutes,action.type==='travel'
        ? {type:'travel',destinationId:action.destinationId}:{type:'wait'});
      world=settled.world;events=settled.events;
      beginPlayerSceneTurn(world,turnInput,{turnId:txId});
      captureWorldChanges(state.astraWorld,world,{turnId:txId,action:action.type});
      propagateCausality(world);
      settleWorldRules(world,Object.values(ensureSimulation(world).events).filter(event=>!previousCausalIds.has(event.id)));
      const scene=sceneAffordances(world);
      const trip=world.player.travel;
      narration={blocks:[{type:'narr',text:trip
        ? `我沿着通往${world.locations[trip.to]?.name||'目的地'}的道路继续前行；还需${Math.max(1,Math.ceil(trip.arriveAt-world.minute))}分钟。沿途的时辰、人物和局势照常变化。`
        : action.type==='travel'?`我抵达了${scene.locationName||'目的地'}，这段行程已走完。`
        : `我在${scene.locationName||world.locations[world.player.locationId]?.name||'此地'}停留了${action.minutes}分钟。`},
        ...events.filter(e=>e.playerWitnessed&&e.summary).slice(-6).map(e=>({type:'sys',text:e.summary}))]};
    } else {
      const conversation = resolveAstraConversation(state.astraWorld, turnInput.speech||turnInput.action, recent);
      const draft = structuredClone(state.astraWorld);
      beginPlayerSceneTurn(draft,turnInput,{turnId:txId});
      ensureSimulation(draft);
      const settledStoryReplies=action.type==='reality'?[]:settleExplicitStoryReply(draft,turnInput,{turnId:txId});
      const intentTarget = Object.values(draft.characters).find(npc => !draft.player.travel && npc.alive && !npc.travel
        && npc.locationId === draft.player.locationId && rawInput.includes(npc.name))?.id || conversation?.targetId;
      const intent = action.type==='reality'
        ? {performed:true,modality:'reality',targetId:intentTarget||null,risk:0,warning:''}
        : assessIntent(draft, turnInput, intentTarget);
      draft.simulation.intents[txId] = { ...intent, id: txId, minute: draft.minute,
        ...(openInput && turnInput.action ? {evidence:playerInputExcerpt(turnInput.action),evidenceSourceId:txId} : {}) };
      if (intent.warning) companionNotification(draft, 'intent:' + txId, intent.warning, txId, 'urgent');
      recordHeardSpeech(draft, turnInput.speech, conversation?.targetId, exactInput?txId:null);
      const settled = advanceAstraWorld(draft, action.minutes, action.type === 'travel'
        ? { type: 'travel', destinationId: action.destinationId } : { type: 'speech' });
      world = settled.world;
      events = settled.events;
      reconcileStories(world);
      if(state.story.flags.seededOpening&&!world.flags.playerScene){
        const resident=ensureSceneResident(world,{turnId:txId});
        if(resident&&turnInput.speech)recordHeardSpeech(world,turnInput.speech,resident.id,exactInput?txId:null);
      }
      const beforeAction = structuredClone(world);
      try {
        if (action.type === 'use_generated_item') {
          const used = consumeGeneratedItem(world, action.itemId);
          world = used.world;
          events.push(used.event);
        } else settleOrdinaryAction(world, action,txId);
      } catch (error) {
        if (!openInput || reality) throw error;
        action.attempt = blockedAttempt(action.type,error);
        world = beforeAction;
      }
      captureWorldChanges(beforeAction, world, { turnId: txId + ':mechanical', action: action.type });
      propagateCausality(world);
      settleWorldRules(world, Object.values(ensureSimulation(world).events).filter(event => !previousCausalIds.has(event.id)));
      const directed = directAstraScene(world, events, {targetId:conversation?.targetId});
      if (directed.event) events.push(directed.event);
      const projected = projectAstraWorld(state, world);
      const participant={...conversation,presentAtStart:Boolean(conversation?.targetId)};
      const packet = compileAstraContext(projected, rawInput, recent,{conversation:participant});
      if(settledStoryReplies.length)packet.settledStoryReplies=settledStoryReplies;
      if(action.attempt)packet.actionAttempt=action.attempt;
      packet.turnStart = {minute:state.astraWorld.minute,locationId:state.astraWorld.player.locationId,
        locationName:state.astraWorld.locations[state.astraWorld.player.locationId]?.name||'',
        travel:structuredClone(state.astraWorld.player.travel||null)};
      packet.narrativeContinuity={sameScene:world.player.locationId===state.astraWorld.player.locationId
        &&Boolean(world.player.travel)===Boolean(state.astraWorld.player.travel),
        recentOpenings:recent.slice(-3).map(t=>(t.blocks||[]).find(b=>b.type==='narr'&&!b.engineOwnedPlayerSpeech)?.text||'').filter(Boolean).map(t=>t.slice(0,80))};
      if ((globalThis.lxNative||globalThis.lxCloud) && typeof globalThis.nativeAction === 'function') {
        try {
          packet.recalledSummaries = (await globalThis.nativeAction('world-memory-search', {
            worldId: state.journeyId, query: turnInput.action || turnInput.speech
          })).slice(0, 4);
        } catch { packet.recalledSummaries = []; }
      }
      packet.playerTurn = { turnId: txId, mode: turnInput.action && !turnInput.speech ? 'action' : 'speech',
        text: original.speech || original.action, speech: original.speech, action: original.action,
        targetId: null, timestamp: now() };
      packet.directorHook = directed.hook;
      packet.turnHandoff = directed.handoff;
      packet.recentImpacts=state.astraWorld.flags.recentSceneImpacts||[];
      if(state.astraWorld.flags.lastSceneImpact?.atMinute===state.astraWorld.minute)
        packet.recentImpact=state.astraWorld.flags.lastSceneImpact;
      packet.planMode = action.type === 'reality' ? 'reality' : 'ordinary';
      packet.settledAction = action.type;
      packet.settledItemId = action.itemId || null;
      packet.intent = intent;
      if (exactInput) packet.companionVoice = {
        recent:(state.systemCompanion?.dialogueMemory||[]).filter(entry=>entry.role==='system').slice(-2).map(entry=>entry.text.slice(0,160)),
        changes:Object.values(ensureSimulation(world).notifications).filter(entry=>!state.astraWorld.simulation?.notifications?.[entry.id])
          .slice(-3).map(entry=>({text:entry.message,sourceId:entry.sourceId}))
      };
      if (conversation) {
        const originalNpc=state.astraWorld.characters[conversation.targetId];
        const firstContact=Boolean(originalNpc)&&!originalNpc.metPlayer&&!(originalNpc.memories||[]).some(m=>m.source==='player-speech'
          ||m.source==='opening-contact'||m.summary&&/顾长生|主角|玩家/u.test(m.summary));
        packet.playerTurn.targetId = conversation.targetId;
        packet.conversation = { targetId: conversation.targetId, targetName: conversation.targetName,
          firstContact,
          absentName: conversation.absentName || null, presentAtStart: Boolean(conversation.targetId),
          startMinute: state.astraWorld.minute,
          knownFacts: conversationEvidence(conversation, 8) };
        packet.affordances = sceneAffordances(world,conversation.targetId);
      }
      const visibleEvents = events.filter(event => event.playerWitnessed).slice(-6);
      const quick=settings.fastDialogue?dialogueFrame(packet):null;
      const authorSource=exactInput?{...packet,input:undefined}:packet;
      const skipAuthor=openInput&&(settings.preferEngineOutcome||lengthError||action.attempt||oversizedPlan||!aiClient?.narrate);
      let authorPacket, authorBudgetError;
      if (!skipAuthor) {
        try {
          authorPacket=reality ? packet : quick||compactNarrativePacket(authorSource,
            exactInput ? {maxChars:Math.min(16000,7000+rawInput.length)} : undefined);
        } catch (error) {
          if (!openInput || error?.code!=='AI_INPUT_BUDGET') throw error;
          authorBudgetError=error.message;
        }
      }
      const messages = [
        { role: 'system', content: 'Roleplay 落仙 in natural Chinese. The player controls the protagonist; respond to this turn, never dictate their choices. Engine facts govern life, location, ownership, memory and time. New changes require worldPlan. Return complete JSON:{"blocks":[{"type":"narr|dlg|sys","name":"only for dlg: real speaker name","text":"Chinese"}],"worldPlan":{"operations":[]}}. No effects or surrounding commentary. narr is what I perceive; dlg contains direct speech only.' },
        { role: 'user', content: `世界事实：${JSON.stringify(authorPacket)}\n本回合已结算事件：${JSON.stringify(visibleEvents)}\n回应本轮实际含义。speech是说话，action是动作尝试；已结算事件不重演，普通动作与明确言灵分开。旁白写我所见所闻，别替我决定。` }
      ];
      const planPrompt=worldPlanPrompt(packet.planMode);
      messages[0].content += '\n' + planPrompt;
      messages[0].content += '\n玩家表达困惑（如“？”）时，要帮助他理解所在地点、眼前人物与可行的下一步，不要把困惑当成未知具体事件。affordances 来自当局状态，供自然承接；围绕真实目标商量行动，提出新委托须经 quest.create 落账。';
      messages[0].content = messages[0].content.replace('不生成物品、修行、移动、死亡或任务效果。', '不在文字中直接生成物品、修行、移动、死亡或任务效果；新变化须经 worldPlan。');
      messages[0].content+='\n'+NARRATIVE_STYLE_RULES;
      messages[0].content+='\nAdd top-level turnCue (same shape as one block) as the final concrete beat awaiting the player. Do not repeat the prior handoff, replace choices with system advice or finish the player action for them.';
      if(quick){messages[0].content=DIALOGUE_PROMPT+'\n'+DIALOGUE_OPERATIONS;messages[1].content='世界事实：'+JSON.stringify(quick);}
      messages[0].content+='\n'+SCENE_CHOICES_PROMPT;
      const baseDraft = structuredClone(world);
      const localName = settings.mode === 'local' ? await localModelName(settings) : '';
      let raw = '';
      let errors = authorBudgetError ? [authorBudgetError] : [];
      let wasTruncated = false;
      let budgetRetried=false;
      const authorDeadline=exactInput ? Date.now()+GAMEPLAY_AUTHOR_TIMEOUT_MS : null;
      const attempts = skipAuthor || authorBudgetError ? 0 : settings.mode === 'local' ? 2 : 3;
      for (let attempt = 0; !narration && attempt < attempts; attempt++) {
        if (signal?.aborted) throw new Error('本回合已取消。');
        if (authorDeadline && authorDeadline <= Date.now()) break;
        onProgress(attempt ? 'repair' : 'generating',attempt?{errors:[...errors],attempt}:undefined);
        try {
          const lawMessages = reality ? realityAuthorMessages(world,packet,original,
            { lean:budgetRetried, clauses, modelName:localName }) : null;
          let requestMessages = reality
            ? [...lawMessages, ...(attempt ? [{ role:'user', content:`上一份敕令提案未通过：${errors.join('；')}。\n重写完整 worldPlan，保留原指令的所有要求，只输出完整 JSON。` }] : [])]
            : settings.mode === 'local'
            ? buildAstraLocalMessages(authorSource, visibleEvents, localName, attempt ? errors : [],
              exactInput ? {quick} : undefined)
            : attempt ? [...messages,
              ...(raw&&!wasTruncated?[{role:'assistant',content:raw.slice(0,10000)}]:[]),
              { role: 'user', content: `上一候选未通过：${errors.join('；')}。只修正这些问题，输出完整JSON。若错在worldPlan字段或证据，保留已经合格的场面和人物态度，不要另编一段；若错在复读、事实或空泛结尾，只改相关段落。dlg只留直接对白，动作放narr。每个听者最多一条social.observe，evidence仅用玩家本轮原文。` }] : messages;
          if (openInput && !reality) requestMessages = requestMessages.map((message,index) => index === 0 ? {
            ...message, content:message.content+'\n承接任何玩家输入。普通动作表示实际尝试，按在场、能力和反应叙述成功、躲开、反制或受阻。成功的机械变化只引用已经结算的事实，不因荒诞而空答或丢掉尝试。'
          } : message);
          const lawTokens = clauses.length ? Math.min(3000, 900 + clauses.length * 180) : 1000;
          raw = await aiClient.narrate(attempt === 2 && settings.mode==='hybrid-assist' ? { ...settings, forceCloudAssist: true } : settings,
            { requestType: attempt ? 'repair' : 'world', transactionId: `${txId}:narrative:${attempt}`,
              messages: requestMessages,
              ...(reality ? { realityPlan:true, maxTokens:wasTruncated?Math.min(4096,lawTokens*2):lawTokens,
                ...(clauses.length ? { temperature:0.2 } : {}) }
                :wasTruncated?{maxTokens:1500}:quick?{maxTokens:768}:{}),
              ...(authorDeadline ? {foregroundMs:Math.max(1,authorDeadline-Date.now())} : {}),
              signal, protectBudget: true });
        } catch (error) {
          if (signal?.aborted || error?.code === 'AI_CANCELLED') throw error;
          if (reality && !error?.terminalJob && (error?.code==='AI_QUEUE_PENDING' && error.status===202
            || error?.status===429 && error.code!=='AI_INPUT_BUDGET')) throw error;
          if(reality&&!budgetRetried&&['AI_INPUT_BUDGET','AI_BODY_TOO_LARGE'].includes(error?.code)){
            budgetRetried=true;raw='';
            errors=['保留全部明确目标和操作，使用更精简格式。'];continue;
          }
          if (['AI_INVALID_JSON','AI_OUTPUT_TRUNCATED'].includes(error?.code)) {
            wasTruncated ||= error.code==='AI_OUTPUT_TRUNCATED';
            errors=[reality?'上一回复未形成完整 JSON。省去可选旁白并闭合全部括号。'
              :'上一回复未形成完整JSON。缩短旁白，保留完整worldPlan和blocks并闭合全部括号；不返回半个操作。'];
            continue;
          }
          if (openInput) {
            errors = [clean(error?.message || '叙事服务暂不可用', 100)];
            break;
          }
          if (error?.status || /^AI_(?:RATE|TOKEN|INPUT|AUTH|QUOTA|NOT_CONFIGURED|MODEL|NETWORK|TIMEOUT|CANCELLED|BUSY)/u.test(error?.code||'')) throw error;
          if (!conversation?.targetId || signal?.aborted) throw error;
          errors = [clean(error?.message || '叙事服务暂不可用', 100)];
          break;
        }
        onProgress('validating');
        let parsed;
        try { parsed = clauses.length ? parseWorldPlanProposal(raw) : parseNarration(raw, 'world'); }
        catch (error) {
          if(reality && !clauses.length){try{parsed=parseWorldPlanProposal(raw);}catch{wasTruncated=true;errors=[clean(error?.message||'提案格式未完整',100)];continue;}}
          else if(reality){wasTruncated=true;errors=[clean(error?.message||'提案格式未完整',100)];continue;}
          else{errors = [clean(error?.message || '叙事格式无效', 100)]; continue;}
        }
        parsed.blocks = stripExactPlayerSpeechEcho(parsed.blocks, turnInput.speech,{preserveLength:exactInput});
        const inventedPlayerDialogue=hasInventedPlayerDialogue(parsed.blocks);
        const immediateReality=action.type==='reality';
        if (inventedPlayerDialogue&&!immediateReality) { errors = ['擅自代玩家说话']; continue; }
        if (Object.keys(parsed.effects || {}).length) { errors = ['模型试图提出 Engine 效果']; continue; }
        let candidateWorld = structuredClone(baseDraft);
        try {
          if (reality && (!Array.isArray(parsed.worldPlan?.operations) || !parsed.worldPlan.operations.length
            || parsed.worldPlan.operations.some(op=>!op || op.type==='concept.defer')))
            throw new Error('明确言灵须完整执行，不用concept.defer。数值用实体操作；接触、姿态等无数值经历用experience.record真实落账，不能因没有数值变化留空，也不必把人物改成受伤。');
          if (reality) assertRealityPlanCoverage(parsed.worldPlan, clauses);
          if (parsed.worldPlan) {
            const applied = applyWorldPlan(baseDraft, parsed.worldPlan, { turnId: txId,
              mode: action.type === 'reality' ? 'reality' : 'ordinary', input: turnInput,
              realityStatement:action.statement, realityClauses:clauses,
              conversationTargetId: conversation?.targetId,
              settledAction: action.type, settledItemId: action.itemId, enforceScope: true });
            candidateWorld = applied.world;
            settleWorldRules(candidateWorld, applied.events);
            propagateCausality(candidateWorld);
          }
        } catch (error) { errors = [clean(error.message, 240)];onProgress('validating',{errors,operations:parsed.worldPlan?.operations});continue; }
        reconcilePlayerScene(candidateWorld);
        // Semantic/compound movement uses this same author candidate, unlike
        // the known-law aftermath pass. Establish the real arrival cast before
        // validating its prose, still only on this uncommitted candidate.
        const candidateArrived=!candidateWorld.player.travel&&(baseDraft.player.locationId!==candidateWorld.player.locationId||baseDraft.player.travel);
        const arrivalResident=state.story.flags.seededOpening&&candidateArrived
          ?ensureSceneResident(candidateWorld,{arrival:true,turnId:txId}):null;
        const candidatePacket = compileAstraContext(projectAstraWorld(state, candidateWorld), turnInput.action || turnInput.speech, recent,{conversation:packet.conversation});
        candidatePacket.playerTurn = packet.playerTurn;
        candidatePacket.conversation = packet.conversation;
        candidatePacket.narrativeContinuity=packet.narrativeContinuity;
        candidatePacket.turnHandoff=selectAstraHandoff(candidateWorld,{events,targetId:conversation?.targetId});
        candidatePacket.planMode = packet.planMode;
        candidatePacket.realityApplied = action.type === 'reality'
          && parsed.worldPlan?.operations?.some(operation => operation.type !== 'concept.defer');
        const checked = settings.narrativePolicy==='playable'
          ? preparePlayableNarration(candidateWorld,parsed.blocks,candidatePacket)
          : validateAstraNarration(candidateWorld, parsed.blocks, candidatePacket);
        const livingTarget=conversation?.targetId&&candidateWorld.characters[conversation.targetId]?.alive;
        const answered = !turnInput.speech&&turnInput.action?{ok:true,errors:[]}:validateAstraConversation(checked.blocks,livingTarget?conversation:null,recent);
        if (checked.ok && answered.ok && !inventedPlayerDialogue&&(!immediateReality||checked.blocks.length)) { world = candidateWorld; narration = { blocks: checked.blocks,choices:parsed.choices };if(checked.warnings?.length)world.flags.lastNarrativeWarnings={turnId:txId,codes:checked.warnings};break; }
        if(!exactInput&&settings.narrativePolicy==='playable'&&!inventedPlayerDialogue&&checked.errors.length
          &&checked.errors.every(error=>error.code==='second-person-protagonist')
          &&validateAstraConversation(checked.blocks,conversation,recent).ok){
          candidateWorld.flags.lastNarrativeWarnings={turnId:txId,codes:['second-person-protagonist']};
          world=candidateWorld;narration={blocks:checked.blocks};break;
        }
        // Executable reality changes have already passed scope and effect checks.
        // Bad optional prose must not veto the spell or trigger another AI call.
        if(immediateReality){world=candidateWorld;narration={blocks:settledRealityBlocks(state.astraWorld,world)};break;}
        errors = [...checked.errors.map(error => error.message), ...answered.errors];
        if(arrivalResident)errors.unshift(`候选抵达事实：${candidateWorld.locations[candidateWorld.player.locationId].name}近旁真实在场的是${arrivalResident.name}（${arrivalResident.id}，${arrivalResident.occupation||'当地居民'}）。此人属于候选抵达现场；保留原完整worldPlan并修正现场正文，不能重复执行动作。`);
      }
      if (!narration && openInput) {
        if (reality) {
          const partial = applyKnownPartsOfOpenLaw(baseDraft,action.statement,clauses,txId);
          const settled = settleOpenRealityLaw(partial.world,{statement:action.statement,input:original,turnId:txId,
            clauses,conversationTargetId:conversation?.targetId,knownEffectCount:partial.knownEffectCount});
          world=settled.world;
          narration={blocks:settled.blocks};
        } else {
          world=baseDraft;
          narration={blocks:settleOpenAction(world,state.astraWorld,{input:turnInput,action,conversation,turnId:txId})};
        }
        engineConversation=true;
        degradation={degraded:true,code:reality?'ENGINE_OPEN_LAW':'ENGINE_OPEN_INPUT',reasons:errors.slice(0,3)};
      }
      if (!narration && settings.mode==='local' && conversation?.targetId && action.type !== 'reality') {
        const fallback = fallbackAstraConversation(state.astraWorld, conversation);
        const checked = fallback && validateAstraNarration(world, fallback.blocks, { ...packet, recentTurns: [] });
        if (checked?.ok) { narration = { blocks: checked.blocks }; engineConversation = true;
          degradation = { degraded: true, code: 'AI_GROUNDED_RECOVERY', reasons: errors.slice(0,3) };
          narration.blocks.push({ type:'sys',text:'叙事 AI 本轮未能给出有效回复。系统依据命簿作了有限回应；没有替 AI 创建新委托。可在设置中检查模型，或继续交谈。' }); }
      }
      if (!narration) throw Object.assign(new Error(reality?`敕令尚未生效，原文已保留。${errors[0] || 'AI 未能完成可执行提案，请重试。'}`:'回应还在整理，原话和存档已保留，可以续接。'), { code: reality?'AI_REALITY_PLAN_PENDING':'AI_NARRATIVE_INVALID',details:errors });
      const continuingNpc = world.characters?.[conversation?.targetId];
      if (continuingNpc?.alive && !continuingNpc.travel && continuingNpc.locationId === world.player.locationId
        && narration.blocks.some(block => block.type === 'dlg' && block.name === conversation.targetName)) {
        world.flags ||= {};
        world.flags.conversation = { npcId: conversation.targetId, locationId: world.player.locationId, minute: world.minute };
      }
      if (directed.event && !narration.blocks.some(block => String(block.text || '').includes(directed.event.summary))) {
        narration.blocks.push({ type: 'sys', text: `【山河动静】${directed.event.summary}` });
      }
      if (packet.departingNpcs.length) {
        const departing=packet.departingNpcs[0];
        companionNotification(world,'departure:'+txId,`${departing.name}往${world.locations[departing.travel.to]?.name||'别处'}去了。要再找${departing.gender==='female'?'她':'此人'}，得沿那个方向走。`,txId);
      }
    }
    propagateCausality(world);
    settleWorldRules(world, []);
    reconcileMainStory(world);
    reconcileStories(world);
    reconcileQuestArcs(world);
    reconcilePlayerScene(world);
    propagateCausality(world);
    const arrived=!world.player.travel&&(state.astraWorld.player.locationId!==world.player.locationId||state.astraWorld.player.travel);
    if(state.story.flags.seededOpening&&arrived)ensureSceneResident(world,{arrival:true,turnId:txId});
    let impact=describeSceneImpact(state.astraWorld,world,{actionType:action.type,statement:action.statement});
    if(action.type==='attack')impact={...(impact||{}),kinds:[...new Set([...(impact?.kinds||[]),'combat'])],combat:{actorId:action.actorId,...mechanicResult}};
    if(impact)world.flags.lastSceneImpact={...impact,atMinute:world.minute};
    const majorImpact=impact&&impact.kinds.some(kind=>kind!=='health-change');
    if(majorImpact)world.flags.recentSceneImpacts=[...(state.astraWorld.flags.recentSceneImpacts||[]),{...impact,atMinute:world.minute}].slice(-3);
    const authorAftermath=knownRealityPlan||engineAction&&!action.attempt&&!(openInput&&mechanicResult?.outcome)&&!['use_inventory','train'].includes(action.type);
    if(!settings.autoAftermath&&authorAftermath&&majorImpact&&settings.renderSettledScenes!==false&&aiClient?.narrate){
      onProgress('generating');
      try {
        const authored=await narrateSettledScene({sourceWorld:state.astraWorld,world,state,input:turnInput,settings,
          transactionId:txId,aiClient,recent,signal,impact,handoff:selectAstraHandoff(world,{events}),actionType:action.type});
        world=authored.world;narration={blocks:authored.blocks};settledAuthored=true;
      } catch (error) {
        if (!openInput || signal?.aborted || error?.code==='AI_CANCELLED') throw error;
      }
    }else if(authorAftermath&&majorImpact){
      const prose=conciseEngineAftermath(state.astraWorld,world,{actionType:action.type});
      if(prose.length)narration={blocks:prose};
    }
    if (exactInput && !narration.blocks.some(block=>block.type==='sys')) {
      const reply = privateCompanionBeat(state.astraWorld,world,impact,txId);
      if (reply) narration.blocks.push(reply);
    }
    if (world.terminal?.ended)
      companionNotification(world, 'terminal:' + txId, '此世的终局已经落定。命簿保存了造成这一刻的变化。', txId, 'urgent');
    const previousNotices = state.astraWorld.simulation?.notifications || {};
    for (const notice of Object.values(ensureSimulation(world).notifications).filter(row => !previousNotices[row.id]).slice(-8)) {
      if(action.type==='reality'&&/成了。这次改写|改写牵动的因果|世界状态已由/u.test(notice.message))continue;
      narration.blocks.push({ type: 'sys', text: notice.message, sourceId: notice.sourceId });
    }
    const injury=injuryNotice(state.astraWorld,world);
    if(injury&&action.type!=='reality'&&!narration.blocks.some(b=>/受伤|伤得|疼痛|伤口/u.test(b.text)))narration.blocks.push(injury);
    if(action.type==='reality')world.flags.realityInvocations=(Number(state.astraWorld.flags.realityInvocations)
      ||Number(state.astraWorld.historyArchive?.counts?.reality_mutation||0)+state.astraWorld.history.filter(e=>e.type==='reality_mutation').length)+1;
    world.flags.pendingAftermath=null;
    const liveHere=new Set(Object.values(world.characters).filter(n=>n.alive&&!n.travel&&!world.player.travel&&n.locationId===world.player.locationId).map(n=>n.name));
    const addressed=resolveAstraConversation(state.astraWorld,turnInput.speech||turnInput.action,recent);
    const liveTarget=world.characters[addressed?.targetId];
    const targetName=liveTarget?.alive&&!liveTarget.travel&&liveTarget.locationId===world.player.locationId?liveTarget.name:null;
    const hasReply=narration.blocks.some(b=>b.type==='dlg'&&liveHere.has(b.name)&&(!targetName||b.name===targetName));
    if(settings.autoAftermath&&!world.terminal?.ended&&world.player.alive
      &&(knownRealityPlan||engineAction&&majorImpact||(action.type==='reality'||turnInput.action&&liveHere.size)&&!hasReply))
      world.flags.pendingAftermath=pendingAftermath(state.astraWorld,world,{turnId:txId,input:turnInput,actionType:action.type,impact,targetId:targetName?liveTarget.id:null});
    rememberPlayerScene(world,narration.blocks,{turnId:txId,input:turnInput});
    rememberSceneChoices(world,narration.choices,{turnId:txId});
    if (signal?.aborted) throw new Error('本回合已取消。');
    narration = exactInput ? {...narration,blocks:[...exactPlayerBlocks(original),...narration.blocks]}
      : injectExactPlayerSpeech(narration, turnInput.speech);
    const committed = projectAstraWorld(state, world);
    committed.systemCompanion ||= {};
    committed.systemCompanion.dialogueMemory = [...(committed.systemCompanion.dialogueMemory || []),
      ...narration.blocks.filter(block => block.type === 'sys').map(block => ({ role: 'system', text: block.text }))].slice(-24);
    committed.updatedAt = new Date(now()).toISOString();
    const summary = summarizeWorldTurn({ before: state.astraWorld, after: world, input: turnInput, action, events });
    const actualProvider = !settledAuthored&&(knownRealityPlan || engineConversation || engineAction) ? 'engine' : aiClient.loadSticky?.(state.journeyId)?.provider || settings.provider || settings.mode || 'groq';
    const turn = { id: txId, kind: 'world', ...(reality?{reality:true}:{}), ...(exactInput?{exactInput:true}:{}),
      userText: rawInput, speech: original.speech, actionText:original.action, provider: actualProvider,
      cloudAssist: settings.mode === 'hybrid-assist' && actualProvider !== 'local' && actualProvider !== 'engine',
      model: settledAuthored?settings.model||'':knownRealityPlan ? 'reality-mutation' : engineAction ? 'world-clock' : engineConversation ? 'grounded-interaction' : settings.model || '',
      ...(degradation ? { diagnostics: degradation } : {}),
      summary, blocks: narration.blocks, createdAt: committed.updatedAt };
    onProgress('saving');
    if (stateStore) {
      let journaled = migrateGameState({ ...committed, transactionJournal: { type: 'ai-world-turn', turn } }, mode);
      journaled = stateStore.saveAutoIfJourney
        ? await stateStore.saveAutoIfJourney(mode, journaled, state.journeyId, state.revision)
        : stateStore.saveAuto(mode, journaled) || journaled;
      try {
        await transcriptStore.appendTurn(committed.journeyId, turn);
        const clear = migrateGameState({ ...journaled, transactionJournal: null }, mode);
        state = stateStore.saveAutoIfJourney
          ? await stateStore.saveAutoIfJourney(mode, clear, state.journeyId, journaled.revision, txId)
          : stateStore.saveAuto(mode, clear) || clear;
      } catch (error) {
        // The world and its journal were already saved. Resume writing the
        // chronicle without generating or charging for the same law twice.
        if (reality || openInput) return { ok:true, historyPending:true, state:journaled, blocks:narration.blocks, turn };
        throw error;
      }
    } else {
      await transcriptStore.appendTurn(committed.journeyId, turn);
      state = migrateGameState(committed, mode);
    }
    return { ok: true, state, blocks: narration.blocks, turn };
  } catch (error) { return asError(error, rawInput, txId, state); }
}
