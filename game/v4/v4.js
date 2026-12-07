import '../cloud-bridge.js';
import {createPendingTurns, isPendingLaw, shouldSettleQueuedLaw, queuedLawBeforeInput} from '../pending-turn.js';
import {createSaveSession} from '../beta4/save-session.js';
import {createAstraOpening} from '../astra-opening.js';
import {sceneChoices}from '../astra-choices.js';
import {createLawQueueResume}from '../beta4/law-queue-resume.js';
import {storyView} from '../astra-story.js';
import {bindJourneyAi,journeyAiSettings,JOURNEY_PROVIDERS} from '../journey-ai.js';
import {realmLabel} from '../astra-rules.js';
import {recentEchoSummary} from '../turn-summary.js';
import {createTurnFlow} from '../turn-flow.js';
import {campaignGuidance} from '../campaign.js';
import {createSaveUI} from '../beta4/save-ui.js';
import { ensureV31Canon, v31Snapshot } from '../v4-engine.js';
import { QUESTS, NPCS, LOCATIONS, getAvailableActions } from '../game-engine.js';
import { createMainStoryState } from '../astra-main-story.js';
import { createStorage } from '../storage.js';
import { createTranscriptStore } from '../transcript-store.js';
import { createAiTurnRunner } from '../ai-turn.js';
import { createV31HybridClient, V31_PROVIDER_DEFAULTS } from '../v4-hybrid-client.js';
import { normalizePlayerTurnInput, serializePlayerTurn, readExactPlayerTurnInput, validateExactPlayerInput,
  realityStatementForTurn, MAX_EXACT_PLAYER_INPUT_CHARS } from '../player-turn.js';
import { inventoryRows, availableItemRows, realityInvocationCount, questRows, characterRows, commitmentRows, nearbyCharacterRows } from '../beta4/rpg-view.js';
import { commitInventoryAction } from '../beta4/inventory-command.js';
import { createExperience } from '../beta4/experience.js';
const $ = (id) => document.getElementById(id);

const dom = Object.fromEntries([
  'titleScreen','gameShell','newJourneyButton','continueJourneyButton','sceneTitle','playerName','realmValue','hpValue','hpBar',
  'spiritValue','spiritBar','qiValue','goldValue','timeValue','lawCount','systemLine','locationValue','weatherValue','turnValue',
  'storyLocation','scenePeriod','sceneWeather','sceneThreat','storyScroll','suggestionStrip','composer',
  'speechInput','actionInput','sendButton','questHeadline','questDetail','characterChips','memoryPreview','echoList','saveButton','titleButton',
  'exitGameButton','systemChatButton','systemChatLayer','systemInput','systemChatResponse','sendSystemButton','closeSystemChat','systemFeed','systemDockActions','systemArchiveActions','systemDockInput','systemDockSend','audioButton',
  'lawInvokeButton','lawLayer','lawInput','lawCostHint','lawSubmitButton','lawCloseButton','lawCancelButton',
  'toast','worldDrawer','drawerBackdrop','drawerTitle','drawerContent','closeDrawer','petalField'
].map(id => [id, $(id)]));

const stateStore = createStorage();
const transcriptStore = createTranscriptStore();
const aiClient = createV31HybridClient();
if(!localStorage.getItem('luoxian_cloud_beta_preset_v1')){
  aiClient.saveSettings({mode:'groq',preferred:'groq'});
  localStorage.setItem('luoxian_cloud_beta_preset_v1','1');
}
const aiRunner = createAiTurnRunner({ aiClient, transcriptStore, stateStore });
const pendingTurns=createPendingTurns();

let state = null;
let transcript = [];
let systemTranscript=[];
let systemRevealEntries=null;
let aftermathTimer=null;
let aftermathAttempt=null;
const lawQueue=createLawQueueResume({getState:()=>state,readPending:s=>pendingTurns.read(s),
 isReady:()=>!turnBusy&&!document.hidden&&!dom.gameShell.hidden&&!saveUI?.isBusy()&&!experience.isWriting()&&turnFlow.state()==='idle',
 submit:(input,id)=>submitTurn(input,{expectedPendingId:id})});
let activeDrawer = 'world';
let toastTimer;
const cpuCores = Number(navigator.hardwareConcurrency || 8);
const deviceRam = Number(navigator.deviceMemory || 0);
const lowSpecUI = cpuCores <= 8 || (deviceRam > 0 && deviceRam <= 8);
if (lowSpecUI) document.documentElement.classList.add('low-spec-ui');
let turnBusy = false;
let committedReveal=null;
async function finishCommittedReveal(){if(committedReveal){const reveal=committedReveal;experience.skip();await reveal;}}
let activeTurnController=null;
let activeLawId=null;
window.addEventListener('lx:cancel-ai-wait',()=>activeTurnController?.abort());
window.addEventListener('lx:request-state',e=>{
  if(turnBusy&&['queued','quota-wait','cooldown'].includes(e.detail?.phase))
    dom.systemLine.textContent=`云端正在排队 · ${Math.ceil((e.detail.ms||0)/1000)} 秒后继续；原话和命簿保留，可停止等待。`;
});
const turnFlow = createTurnFlow({ cooldownMs: 0 });
let menuBusy = false;
let experience;let saveUI;
const saveSession=createSaveSession({stateStore,transcriptStore});
const audioEngine = {unlock:()=>experience?.audio.unlock(),sfx:(...args)=>experience?.audio.sfx(...args),setIntensity:(...args)=>experience?.audio.setIntensity(...args),isEnabled:()=>experience?.audio.isEnabled()??true,setEnabled:(v)=>experience?.audio.setEnabled(v)};

function safeLoad() {
  try {
    const loaded = saveSession.peek();
    if (!loaded) return null;
    const clean = ensureV31Canon(loaded, 'ai');
    const snap = v31Snapshot(clean);
    return snap?.player?.name ? clean : null;
  } catch {
    return null;
  }
}

async function loadTranscript(journeyId) {
  try {
    const turns = await transcriptStore.allTurns(journeyId);
    systemTranscript=systemArchive(turns);
    transcript = turns.slice(-240).filter(turn => turn.kind !== 'system').map(turn => ({
      input: turn.userText || '',
      speech: turn.speech || '',
      action: turn.actionText || '',
      blocks: turn.blocks || [],
      summary: turn.summary || '',
      at: turn.createdAt || '',
      turn: 0,
      provider: turn.provider || '',
      model: turn.model || ''
    }));
  } catch {
    transcript = [];
  }
}

function persist() {
  if (!state) return;
  state = stateStore.saveAuto('ai', ensureV31Canon(state, 'ai')) || state;
}

function runnerSettings() {
  const settings = journeyAiSettings(state,aiClient.loadSettings());
  const mode = settings.mode || 'local';
  const profileProvider = mode === 'auto-stable'
    ? (settings.preferred || 'groq')
    : mode === 'hybrid-assist' ? 'local' : mode;
  return {
    ...settings,
    renderSettledScenes:false,
    autoAftermath:true,
    narrativePolicy:'playable',
    openInputOutcomes:true,
    exactPlayerInput:true,
    fastDialogue:true,
    provider: profileProvider,
    model: settings.models?.[profileProvider] || V31_PROVIDER_DEFAULTS[profileProvider]?.model || '',
    journeyId: state?.journeyId || ''
  };
}

function showToast(message) {
  clearTimeout(toastTimer);
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  toastTimer = setTimeout(() => { dom.toast.hidden = true; }, 1800);
}

function absoluteMinutes(value) {
  return (Number(value.story.day || 1) - 1) * 1440 + Number(value.story.minuteOfDay || 0);
}

function formatClock(value) {
  const minute = Number(value.story.minuteOfDay || 0);
  const h = String(Math.floor(minute / 60)).padStart(2, '0');
  const m = String(minute % 60).padStart(2, '0');
  return `第 ${value.story.day} 日 · ${value.story.period} · ${h}:${m}`;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function rebuildStory() {
  experience.clear();
  const opening = dom.storyScroll.querySelector('.story-opening');
  dom.storyScroll.replaceChildren();
  if (opening && !transcript.length) {opening.textContent=`你身在${state.story.location}。此生命簿已接续，请沿眼前目标继续。`;dom.storyScroll.append(opening);}
  experience.renderHistory(transcript.slice(-60));
}

function renderSuggestions(suggestions = []) {
  dom.suggestionStrip.replaceChildren();
  if (state.astraWorld && !state.astraWorld.flags?.legacyMigration) {
    suggestions=sceneChoices(state.astraWorld);
  } else suggestions=state.campaign?.status==='active'?[...campaignGuidance(state).options,...suggestions]:[];
  for (const suggestion of suggestions.slice(0, 7)) {
    const button = node('button', '', suggestion.label || suggestion.command || '行动');
    button.type = 'button';
    button.addEventListener('click', () => {
      dom.speechInput.value=suggestion.speech||'';
      dom.actionInput.value = suggestion.action || suggestion.command || (!suggestion.speech?suggestion.label:'') || '';
      const details = document.getElementById('actionDetails');
      if (details) details.open = Boolean(dom.actionInput.value);
      (suggestion.speech?dom.speechInput:dom.actionInput).focus();
    });
    dom.suggestionStrip.append(button);
  }
}

function activeQuest() {
  if (state.astraWorld && !state.astraWorld.flags?.legacyMigration) {
    const active=Object.values(state.astraWorld.quests||{}).filter(q=>['active','mutated','accepted'].includes(q.state));
    const quest = active.find(q=>q.mainStory)||active[0];
    if (quest) return { quest: { title: quest.title || quest.name || '眼前之事', description: quest.summary || quest.objective || '此事会随世界时间变化。' } };
    return { quest: { title: '此世由你起笔', description: '世间人物各有去处，机缘与危机按时发生。先观察、交谈，或自行上路。' } };
  }
  const first=questRows(state).find(q=>q.status==='进行中');if(first)return {quest:first};const thread=(state.journeyWorld?.threads||[]).find(t=>!['resolved','completed','failed','closed'].includes(t.status));if(thread)return {quest:{title:thread.title,description:thread.evidence||'沿着此事留下的线索继续。'}};
  if (state.story.location.includes('赵府')) return { quest: { title: '柴门之外', description: '离开赵府，救下被牵连的人，并找到真正进入修行世界的路。' } };
  return { quest: { title: '此世未完', description: '世界会根据行动、人物、线索与时间继续产生后果。' } };
}

function renderHud() {
  const snap = v31Snapshot(state);
  dom.gameShell.dataset.scene = state.astraWorld ? 'world' : state.story.location.includes('柴房') ? 'woodshed' : 'world';
  dom.playerName.textContent = snap.player.name;
  dom.realmValue.textContent = state.astraWorld?.player?.cultivation?.realm
    ? realmLabel(state.astraWorld, state.astraWorld.player.cultivation.realm) : snap.player.realm;
  dom.hpValue.textContent = `${state.player.hp} / ${state.player.maxHp}`;
  dom.spiritValue.textContent = `${state.player.spirit} / ${state.player.maxSpirit}`;
  dom.qiValue.textContent = String(state.player.qi);
  dom.goldValue.textContent = String(state.player.gold);
  const dead = Boolean(state.story.flags?.playerDead || state.astraWorld?.terminal?.ended || state.astraWorld?.player?.alive === false)
    || (!state.astraWorld && state.campaign?.status==='complete');
  dom.hpBar.style.width = dead ? '0%' : `${Math.max(2, state.player.hp / state.player.maxHp * 100)}%`;
  dom.spiritBar.style.width = `${Math.max(2, state.player.spirit / state.player.maxSpirit * 100)}%`;
  dom.timeValue.textContent = formatClock(state);
  dom.sceneTitle.textContent = state.story.location;
  dom.storyLocation.textContent = state.story.location;
  dom.locationValue.textContent = state.story.location;
  dom.scenePeriod.textContent = formatClock(state);
  dom.weatherValue.textContent = state.worldState.weather || '未知';
  dom.sceneWeather.textContent = state.worldState.weather || '未知';
  dom.turnValue.textContent = String(state.memory.turnCount || 0);
  dom.lawCount.textContent = `已兑现 ${realityInvocationCount(state)} 条`;

  const danger = state.astraWorld ? Math.ceil(Number(state.astraWorld.locations?.[state.astraWorld.player.locationId]?.risk || 0) / 25)
    : Number(state.director?.dangerClocks?.zhaoPursuit || 0);
  const arrived = !state.astraWorld && Boolean(state.story.flags?.zhaoPursuitArrived);
  dom.sceneThreat.textContent = dead ? '命途已断' : state.astraWorld ? '世界自行运转中'
    : arrived ? '追兵已至' : danger >= 2 ? '危机逼近' : '局势流动中';
  const locked = turnBusy || experience.isWriting() || turnFlow.state() !== 'idle';
  dom.sendButton.disabled = dead || locked;
  dom.speechInput.disabled = dead || (locked&&!committedReveal && turnFlow.state() !== 'cooldown');
  dom.actionInput.disabled = dead || (locked&&!committedReveal && turnFlow.state() !== 'cooldown');

  const guidance = state.astraWorld && !state.astraWorld.flags?.legacyMigration
    ? { title: activeQuest().quest.title, objective: activeQuest().quest.description, why: '' }
    : campaignGuidance(state);
  dom.questHeadline.textContent = guidance.title;
  dom.questDetail.textContent = `${guidance.objective}　${guidance.why}`;
  dom.characterChips.replaceChildren();
  const nearby = nearbyCharacterRows(state);
  if (!nearby.length) dom.characterChips.append(node('span', '', state.astraWorld?.player.travel?'正在路途中':'此处暂无可交谈的人'));
  for (const character of nearby) dom.characterChips.append(node('span', '', character.name));

  const recent = (state.memory.facts || []).slice().reverse().find(f => f.predicate === 'turn-outcome' || f.predicate === 'moved');
  dom.memoryPreview.textContent = recent?.object || (state.astraWorld
    ? `此世始于${state.story.location}；人物、时辰与因果均在命簿中持续记录。`
    : '醒来于赵府柴房；前世记忆、系统与言出法随均已记录。');
}

function renderEchoes() {
  dom.echoList.replaceChildren();
  const turns = transcript.slice(-6).reverse();
  if (!turns.length) turns.push({ input: '此世开始', at: '第 1 日 · 清晨' });
  for (const turn of turns) {
    const li = node('li');
    li.append(node('i'));
    li.append(node('p', '', recentEchoSummary(turn)));
    li.append(node('small', '', turn.at || '已记录'));
    dom.echoList.append(li);
  }
}

function ledgerSection(title, rows) {
  const section = node('section', 'ledger-section');
  section.append(node('h3', '', title));
  for (const [label, value] of rows) {
    const row = node('div', 'ledger-row');
    row.append(node('span', '', label), node('b', '', String(value)));
    section.append(row);
  }
  return section;
}

function renderDrawer(tab = activeDrawer) {
  activeDrawer = tab;
  for (const button of document.querySelectorAll('[data-drawer-tab]')) button.classList.toggle('active', button.dataset.drawerTab === tab);
  dom.drawerContent.replaceChildren();
  const snap = v31Snapshot(state);

  if (tab === 'world') {
    dom.drawerTitle.textContent = '世界脉络';
    dom.drawerContent.append(
      ledgerSection('此刻', [
        ['地点', state.story.location], ['天时', formatClock(state)], ['天气', state.worldState.weather || '未知'],
        ['回合', state.memory.turnCount], ['世界分钟', absoluteMinutes(state)]
      ]),
      ledgerSection('规则锚点', [
        ['来历', '带着前世记忆穿越而来'], ['系统', '规则层持续存在'], ['言出法随', `已兑现 ${snap.laws.length} 条`],
        ['叙事原则', '游戏状态优先，叙事不得覆盖事实']
      ]),
      ledgerSection('危险', Object.entries(snap.threats).map(([key, value]) => [key, value]))
    );
  } else if (tab === 'inventory') {
    dom.drawerTitle.textContent='乾坤行囊';
    dom.drawerContent.append(node('p','local-ledger-note','随身物品、附近掉落物与待收下的赠予。使用、装备、拾取会实际改变行囊。'));
    const rows=[...inventoryRows(state),...availableItemRows(state)];
    if(!rows.length)dom.drawerContent.append(ledgerSection('行囊空空',[['此刻','尚无持有物品']]));
    for(const item of rows){
      const details=[['数量',item.amount],['作用',item.description]];
      if(item.asset){details.push(['护命余次',item.asset.charges??0]);const source=item.asset.provenance?.source||item.asset.provenance?.sourceId||item.asset.sourceId; if(source)details.push(['来历',source]);}
      const card=ledgerSection(item.name,details);
      const actions=item.actions||(item.equippable?[{id:'equip',label:'装备'}]:item.usable?[{id:'use',label:'使用'}]:[]);
      if(actions.length){const controls=node('div','item-controls');for(const action of actions){const button=node('button','',action.label);button.type='button';button.dataset.inventoryAction=action.id;button.dataset.itemName=item.name;if(item.itemId)button.dataset.itemId=item.itemId;button.disabled=Boolean(action.disabled)||((turnBusy||experience.isWriting())&&!committedReveal)||Boolean(state.story.flags?.playerDead)||state.campaign?.status==='complete';if(action.reason)button.title=action.reason;button.addEventListener('click',()=>applyInventoryAction(item.name,action.id,item.itemId));controls.append(button);}card.append(controls);}
      dom.drawerContent.append(card);
    }
    for(const asset of Object.values(state.rpg?.assets||{}).filter(a=>a.kind==='skill'||a.kind==='system'))dom.drawerContent.append(ledgerSection(asset.name,[['类别',asset.kind==='skill'?'保命技能':'系统护佑'],['余次',asset.charges],['规则',asset.description||'致命时自动判定']]));
  } else if (tab === 'causality') {
    dom.drawerTitle.textContent='因果命簿';
    const entries=[...(state.rpg?.ledger||[])].reverse();
    dom.drawerContent.append(node('p','local-ledger-note','这里记录实际结算的获得、消耗与生死因果。过去获得的护命能力不会因为聊天记录变长而失效。'));
    const deliveries=commitmentRows(state);
    for(const delivery of deliveries.slice(0,32))dom.drawerContent.append(ledgerSection(delivery.status+' · '+delivery.itemName,
      [['提出者',delivery.fromName],['当前归属',delivery.ownerName],['约定',delivery.description]]));
    if(!entries.length&&!deliveries.length)dom.drawerContent.append(ledgerSection('尚无结算',[['此世','重要物品与生死事件将在这里留痕']]));
    for(const event of entries.slice(0,100))dom.drawerContent.append(ledgerSection(event.name||({death:'此世归寂',revival:'绝境逢生',acquired:'因缘所得',consumed:'物品消耗'}[event.kind]||'因果落定'),[['经过',event.text||event.cause||event.kind],['回合',event.turn??'已记录'],...(event.chargesRemaining!==undefined?[['剩余次数',event.chargesRemaining]]:[])]));
  } else if (tab === 'character') {
    dom.drawerTitle.textContent = '人物与修行';const mine=characterRows(state);dom.drawerContent.append(ledgerSection(state.player.name,[['境界',mine.realm],['气血',state.player.hp+' / '+state.player.maxHp],['灵力',state.player.spirit+' / '+state.player.maxSpirit],['灵石',state.player.gold],['装备',mine.equipment.map(([,v])=>Array.isArray(v)?v.join('、'):v).join('、')||'无']]));for(const tech of mine.techniques)dom.drawerContent.append(ledgerSection(tech.name,[['功法',tech.description],['状态',tech.equipped?'已装配':'已习得']]));
    const names = snap.knownCharacters.length ? snap.knownCharacters : state.astraWorld ? [] : ['林小满'];
    for (const name of names) {
      const relation = state.relationshipStates?.[name] || {};
      const entity = Object.values(state.memory.entities || {}).find(e => e.name === name);
      dom.drawerContent.append(ledgerSection(name, [
        ['身份', NPCS[name]?.role || entity?.purpose || '旅途中认识的人'],
        ['记录地点', entity?.location || NPCS[name]?.location || '未知'],
        ['信任', relation.trust ?? state.relationships?.[name] ?? 0],
        ['亲近', relation.closeness ?? 0],
        ['戒心', relation.wariness ?? 0],
        ['最近事件', relation.lastEvent || '暂无']
      ]));
    }
  } else if (tab === 'quests') {
    dom.drawerTitle.textContent = '任务与牵挂';
    let count=0;
    if (state.astraWorld) for (const quest of Object.values(state.astraWorld.quests || {})) {
      count++;
      dom.drawerContent.append(ledgerSection(`${quest.state} · ${quest.title}`, [
        ['目标', quest.primaryGoals?.join('；') || '尚未确定'], ['期限', Number.isFinite(quest.deadline)?`第 ${Math.floor(quest.deadline / 1440) + 1} 日`:'未约定'],
        ['报酬', quest.state === 'completed' ? quest.earnedRewards?.join('、') : quest.lostRewards?.length ? '已经失去' : quest.rewards?.join('、')]
      ]));
    }
    else for(const q of questRows(state)){count++;dom.drawerContent.append(ledgerSection(q.status+' · '+q.title,[['说明',q.description],['进度',q.progress]]));}
    for (const thread of state.journeyWorld?.threads || []) {
      count++;
      dom.drawerContent.append(ledgerSection(`${thread.kind} · ${thread.title}`, [['状态', thread.status], ['依据', thread.evidence]]));
    }
    if(state.astraWorld)for(const thread of storyView(state.astraWorld,{limit:Infinity})){
      count++;const labels={pending:'尚待回应',planned:'计划中',accepted:'已答应',resolved:'已达成',declined:'已谢绝',withdrawn:'已撤回',missed:'已错过',cancelled:'已终止'};
      dom.drawerContent.append(ledgerSection((labels[thread.state]||thread.state)+' · '+thread.title,[['线索',thread.summary],['相关人物',state.astraWorld.characters[thread.ownerId]?.name||state.player.name],['地点',state.astraWorld.locations[thread.locationId]?.name||'未知'],['约定时辰',thread.dueAt==null?'未约定':`第 ${Math.floor(thread.dueAt/1440)+1} 日 ${String(Math.floor(thread.dueAt%1440/60)).padStart(2,'0')}:${String(thread.dueAt%60).padStart(2,'0')}`]]));
    }
    if (!count) dom.drawerContent.append(ledgerSection(state.astraWorld ? '此世未有已接任务' : '柴门之外', [['类型','当前'],['说明',state.astraWorld ? '人物与组织会自行行动；机缘随时间开启，也可能错过。' : '先活着走出赵府，再决定此世要怎么活。']]));
  } else if (tab === 'map') {
    dom.drawerTitle.textContent = '山河地图';
    const known = snap.knownLocations.length ? snap.knownLocations : [state.story.location];
    for (const name of known) {
      const entity = Object.values(state.memory.entities || {}).find(e => e.kind === 'location' && e.name === name);
      const info = LOCATIONS[name];
      const row = node('div', `map-node ${name === state.story.location ? 'current' : ''}`);
      row.append(node('i'), node('div'));
      row.lastChild.append(node('b', '', name), node('p', '', info?.description || entity?.description || `记录于 ${entity?.location || '旅途'}`));
      dom.drawerContent.append(row);
    }
  } else {
    dom.drawerTitle.textContent = '记忆';
    const facts = [...(state.memory.facts || [])].reverse();
    if (!facts.length) dom.drawerContent.append(node('p', 'memory-card', '尚无记忆。'));
    for (const fact of facts.slice(0, 50)) {
      const card = node('div', 'memory-card', fact.object || fact.predicate || '已记录');
      if (fact.locked) card.dataset.locked = 'true';
      dom.drawerContent.append(card);
    }
  }
}

function openDrawer(tab = 'world') {
  renderDrawer(tab);
  dom.drawerBackdrop.hidden = false;
  dom.worldDrawer.hidden = false;
}

function closeDrawer() {
  dom.drawerBackdrop.hidden = true;
  dom.worldDrawer.hidden = true;
}

async function applyInventoryAction(name,action,itemId){
  await finishCommittedReveal();
  if(!state||turnBusy||saveUI?.isBusy()||experience.isWriting()||state.story.flags?.playerDead)return;
  const awaitingLaw = pendingTurns.read(state);
  if (shouldSettleQueuedLaw(awaitingLaw,{manual:true})) {
    const settled = await submitTurn(awaitingLaw.input,{expectedPendingId:awaitingLaw.id,manualEngine:true});
    if (settled !== true || !state || turnBusy || state.story.flags?.playerDead) return;
  }
  interruptOptionalAftermath();
  const before=structuredClone(state);turnBusy=true;renderHud();renderDrawer('inventory');
  try{
    const result=await commitInventoryAction(state,{name,action,itemId},{stateStore,transcriptStore});
    if(!result.ok){state=result.state;renderAll();showToast(result.error||'当前无法使用此物品');return;}
    state=result.state;
    if(!result.historyPending){
      try{await saveSession.committed(state);}catch(error){showToast('物品已结算；续玩检查点待恢复：'+error.message);}
    }
    transcript.push({blocks:result.blocks,summary:result.turn.summary,input:result.turn.userText,at:formatClock(state)});
    await revealTurn(result.blocks,'',{animate:false});
    renderAll({suggestions:getAvailableActions(state)});
    experience.showEvents(before,state);audioEngine.sfx('quest');
    showToast(result.historyPending?'物品已结算，记录待恢复；下次操作会先重试保存。':result.blocks.map(b=>b.text).join(' '));
  }catch(error){showToast('物品未结算：'+error.message);}
  finally{turnBusy=false;renderAll({suggestions:getAvailableActions(state)});}
}

function aftermathWork(){
  return state?.astraWorld?.flags?.pendingAftermath||
    (state?.transactionJournal?{generation:0}:null);
}
const paintedSystemMessages=new WeakMap();
const systemScrollFrames=new WeakSet();
const systemFollowsTail=panel=>panel.scrollHeight-panel.clientHeight-panel.scrollTop<40;
const systemMemory=()=>systemRevealEntries??(systemTranscript.length?systemTranscript:(state?.systemCompanion?.dialogueMemory||[]));

function followSystemTail(panel) {
  if(systemScrollFrames.has(panel))return;
  systemScrollFrames.add(panel);
  requestAnimationFrame(()=>{systemScrollFrames.delete(panel);panel.scrollTop=panel.scrollHeight;});
}

function renderSystemMessages(panel,limit) {
  const entries=systemMemory().slice(-limit);
  const previous=paintedSystemMessages.get(panel);
  if(previous?.length===entries.length&&entries.every((entry,index)=>entry===previous[index]))return panel.lastElementChild;
  const follow=!previous||systemFollowsTail(panel);
  const message=entry=>node('p',entry.role==='player'?'player-msg':'sys-msg',entry.text);
  const prefix=entries.slice(0,-1);
  if(previous?.length&&prefix.length&&prefix.every((entry,index)=>entry===previous[previous.length-prefix.length+index])){
    if(previous.length===limit)panel.firstElementChild?.remove();
    panel.append(message(entries.at(-1)));
  }else{
    const fragment=document.createDocumentFragment();
    entries.forEach(entry=>fragment.append(message(entry)));
    if(!entries.length)fragment.append(node('p','sys-msg','系统在线。'));
    panel.replaceChildren(fragment);
  }
  paintedSystemMessages.set(panel,entries);
  if(follow)followSystemTail(panel);
  return panel.lastElementChild;
}

function withdrawPendingLaw(pending) {
  if(pendingTurns.read(state)?.id!==pending.id||turnFlow.state()==='engine_commit')return;
  lawQueue.stop();pendingTurns.clear();
  if(activeLawId===pending.id)activeTurnController?.abort();
  if(dom.speechInput.value===pending.input.speech)dom.speechInput.value='';
  if(dom.actionInput.value===pending.input.action)dom.actionInput.value='';
  dom.systemLine.textContent='待续敕令已撤回，尚未改写世界。';renderSystemDock();
}

function renderSystemActions() {
  const pending=pendingTurns.read(state);
  const law=isPendingLaw(pending)&&!pending.paused?pending:null;
  const aftermath=!turnBusy&&!aftermathAttempt&&aftermathWork();
  const history=Boolean(state?.transactionJournal);
  const canSettle=!turnBusy&&law?.queued;
  const committing=turnFlow.state()==='engine_commit';
  const key=JSON.stringify([law?.id||'',Boolean(aftermath),history,Boolean(canSettle),committing]);
  for(const holder of [dom.systemDockActions,dom.systemArchiveActions]){
    if(holder.dataset.actionKey===key)continue;
    holder.dataset.actionKey=key;
    holder.replaceChildren();
    if(aftermath){const button=node('button','subtle-button',history?'恢复行记':'接上刚才的反应');button.type='button';button.onclick=()=>resumePendingAftermath();holder.append(button);}
    if(canSettle){
      const button=node('button','subtle-button','由命簿结算');button.type='button';
      button.onclick=()=>submitTurn(law.input,{expectedPendingId:law.id,manualEngine:true});holder.append(button);
    }
    if(law){
      const button=node('button','subtle-button','撤回待续敕令');button.type='button';
      button.id=holder===dom.systemDockActions?'withdrawPendingLaw':'withdrawPendingLawFromArchive';
      button.disabled=committing;button.onclick=()=>withdrawPendingLaw(law);holder.append(button);
    }
    holder.hidden=!holder.childElementCount;
  }
}

function renderSystemDock() {
  if(!state)return;
  renderSystemMessages(dom.systemFeed,20);
  renderSystemActions();
}

async function revealTurn(blocks,speech,{opening=false,previousMemory=[],animate=true}={}){
  systemRevealEntries=opening?[]:[...(systemTranscript.length?systemTranscript:previousMemory)];
  renderSystemDock();
  try{await experience.renderBlocks(blocks,speech,{animate,onSystemStart:row=>{
    const entry={role:'system',text:''};systemRevealEntries.push(entry);
    const element=renderSystemMessages(dom.systemFeed,20);
    if(!dom.systemChatLayer.hidden)renderSystemArchive();
    return {element,onProgress:text=>{
      entry.text=text;
      if(systemFollowsTail(dom.systemFeed))followSystemTail(dom.systemFeed);
      if(!dom.systemChatLayer.hidden){
        const archive=dom.systemChatResponse;
        const follow=systemFollowsTail(archive);
        archive.lastElementChild.textContent=text;
        if(follow)followSystemTail(archive);
      }
    }};
  }});}finally{systemTranscript=systemRevealEntries||[];systemRevealEntries=null;renderSystemDock();}
}

function interruptOptionalAftermath(){
  clearTimeout(aftermathTimer);aftermathTimer=null;
  if(aftermathAttempt&&!aftermathAttempt.saving){
    aftermathAttempt.controller.abort();aftermathAttempt=null;
  }
}

async function resumePendingAftermath(){
  clearTimeout(aftermathTimer);aftermathTimer=null;
  if(!aftermathWork()||aftermathAttempt||turnBusy||saveUI?.isBusy()||experience.isWriting()||dom.gameShell.hidden||document.hidden)return;
  if (shouldSettleQueuedLaw(pendingTurns.read(state),{manual:true})) return;
  const journeyId=state.journeyId,revision=state.revision;
  const attempt={controller:new AbortController(),saving:false};
  aftermathAttempt=attempt;
  const holdCommit=()=>{
    if(aftermathAttempt!==attempt||attempt.controller.signal.aborted)throw Object.assign(new Error('已停止等待人物回应。'),{code:'AI_CANCELLED'});
    attempt.saving=true;turnBusy=true;renderHud();
  };
  if(state.transactionJournal)holdCommit();
  renderSystemActions();
  try{
    dom.systemLine.textContent=state.transactionJournal?'刚才的变化已保存，正在恢复行记…':'刚才的事已经发生，人物正在回应…';
    const result=await aiRunner.runAftermath({state,settings:runnerSettings(),signal:attempt.controller.signal,onProgress:phase=>{if(phase==='saving')holdCommit();}});
    if(aftermathAttempt!==attempt||state?.journeyId!==journeyId||state.revision!==revision)return;
    if(result.stale){
      if(result.currentState){state=ensureV31Canon(result.currentState,'ai');await loadTranscript(state.journeyId);rebuildStory();}
      dom.systemLine.textContent='命簿已有更新，旧回应没有覆盖新进度。';return {stale:true};
    }
    if(result.ok){
      state=ensureV31Canon(result.state,'ai');await saveSession.committed(state);
      if(result.blocks?.length&&!dom.gameShell.hidden){
        const reveal=revealTurn(result.blocks,'',{previousMemory:systemTranscript});committedReveal=reveal;await reveal;committedReveal=null;
        transcript.push({input:'',speech:'',action:'',blocks:result.blocks,summary:result.turn?.summary||'',at:formatClock(state),turn:state.memory.turnCount,phase:'aftermath'});transcript=transcript.slice(-240);
      }
    }else{
      if(result.historyPending||result.narrativeInvalid||result.terminalJob){
        state=ensureV31Canon(result.state,'ai');
        if(!result.historyPending)await saveSession.committed(state);
      }
      const next=aftermathWork();
      const retryable=result.status===429||result.terminalJob||['AI_QUEUE_PENDING','AI_NARRATIVE_INVALID'].includes(result.code);
      const waiting=Boolean(next&&!result.historyPending&&(next.generation||0)<2&&retryable);
      dom.systemLine.textContent=result.historyPending?'刚才的变化已保存，行记待恢复。':waiting?'刚才的变化已保存，人物回应正在接续。':'刚才的变化已保存，可稍后接续人物回应。';
      if(waiting)aftermathTimer=setTimeout(()=>resumePendingAftermath(),4000);
      return {waiting};
    }
  }catch{
    if(aftermathAttempt===attempt)dom.systemLine.textContent='刚才的变化已保存，可以接上人物的后续回应。';
  }finally{
    if(aftermathAttempt===attempt){
      aftermathAttempt=null;
      if(attempt.saving){turnBusy=false;committedReveal=null;}
      if(state)renderAll({suggestions:getAvailableActions(state)});
    }
  }
}

function renderAll({ suggestions } = {}) {
  renderHud();
  renderEchoes();
  renderSystemDock();
  audioEngine.setIntensity(Number(state.director?.dangerClocks?.zhaoPursuit || 0), Number(state.player.hp || 0) / Math.max(1, Number(state.player.maxHp || 1)));
  if (suggestions) renderSuggestions(suggestions);
  if (!dom.worldDrawer.hidden) renderDrawer(activeDrawer);
}

async function submitTurn(input,{expectedPendingId,manualEngine=false}={}) {
  await finishCommittedReveal();
  if (!state) return;
  if (turnBusy || saveUI?.isBusy() || experience.isWriting()) return;
  const availability = turnFlow.state();
  if (availability !== 'idle') {
    if (availability === 'cooldown') showToast(`灵机调息中，${(turnFlow.remainingMs() / 1000).toFixed(1)} 秒后可继续；输入已保留。`);
    return;
  }
  if (state.story.flags?.playerDead||state.astraWorld?.terminal?.ended||(!state.astraWorld && state.campaign?.status==='complete')) { showToast('此世已终；系统仍可交谈，返回标题可重新启程'); audioEngine.sfx('death'); return; }
  const savedPending=pendingTurns.read(state);
  if(expectedPendingId&&(savedPending?.id!==expectedPendingId||savedPending.paused))return false;
  const playerTurn=readExactPlayerTurnInput(input);
  if(savedPending?.input?.invocation&&savedPending.input.speech===playerTurn.speech&&savedPending.input.action===playerTurn.action)
    playerTurn.invocation=true;
  const inputError=validateExactPlayerInput(playerTurn);
  if(inputError){
    if(expectedPendingId)pendingTurns.pause(state,expectedPendingId,inputError);
    dom.systemLine.textContent=inputError;showToast(inputError);
    return {error:inputError};
  }
  const normalized = normalizePlayerTurnInput(playerTurn,{preserveLength:true});
  const statement = realityStatementForTurn(normalized);
  if (!normalized.speech&&!normalized.action) {
    showToast('至少填写“说话”或“动作”其中一项');
    return;
  }
  const earlierLaw = !expectedPendingId && queuedLawBeforeInput(savedPending,playerTurn);
  if (earlierLaw) {
    const settled = await submitTurn(earlierLaw.input,{expectedPendingId:earlierLaw.id,manualEngine:true});
    return settled === true ? submitTurn(playerTurn) : settled;
  }
  if (!turnFlow.begin().ok) return;
  interruptOptionalAftermath();
  turnBusy = true;
  const beforeState = structuredClone(state);
  const serialized = serializePlayerTurn(playerTurn,{exact:true});
  experience.pendingSpeech(playerTurn.speech,{firstPerson:true});
  let committedTurn = false;
  let pending;
  audioEngine.unlock();
  audioEngine.sfx('send');
  dom.sendButton.disabled = true;
  dom.speechInput.disabled = true;
  dom.actionInput.disabled = true;
  dom.systemLine.textContent = statement ? '正在核对敕令的对象和结果…' : '正在结算这一回合：说话逐字保留，动作由世界规则判定。';
  // The committed player blocks replace the transient speech preview.
  experience.followLatest();

  try {
    activeTurnController=new AbortController();
    const settings=runnerSettings();pending=pendingTurns.prepare(state,playerTurn,settings);
    if(shouldSettleQueuedLaw(pending,{manual:manualEngine}))settings.preferEngineOutcome=true;
    activeLawId=statement?pending.id:null;
    renderSystemDock();
    const result = await aiRunner.runWorld({
      state,
      input: playerTurn,
      settings,transactionId:pending.id,
      signal:activeTurnController.signal,
      onProgress: (phase) => {
        if (phase === 'generating' || phase === 'repair') turnFlow.phase('ai_running');
        if (phase === 'saving') {turnFlow.phase('engine_commit');renderSystemActions();}
        dom.systemLine.textContent = phase === 'validating'
          ? '正在核对人物、地点、时间、记忆与因果…'
          : phase === 'saving' ? '正在写入本地命簿与长期记忆…'
          : phase === 'repair' ? '正在接续眼前的变化与人物回应…'
          : '叙事 AI 正在生成这一回合…';
      }
    });

    if (result.ok) {
      committedTurn = true;
      state = ensureV31Canon(result.state, 'ai');
      pendingTurns.clear();
      turnFlow.commit();
      if(result.historyPending){
        try{state=ensureV31Canon(await stateStore.recoverPendingTurn('ai',state,transcriptStore),'ai');}
        catch{/* The authoritative save still contains the world and its recovery journal. */}
      }
      let checkpointSaved = false;
      if(!state.transactionJournal){
        try{await saveSession.committed(state);checkpointSaved=true;}
        catch(error){showToast('续玩检查点未更新；自动命簿仍已保存：'+error.message);}
      }
      if(dom.speechInput.value===playerTurn.speech)dom.speechInput.value='';
      if(dom.actionInput.value===playerTurn.action)dom.actionInput.value='';
      const actionDetails=document.getElementById('actionDetails');if(actionDetails&&!dom.actionInput.value)actionDetails.open=false;
      committedReveal=revealTurn(result.blocks,playerTurn.speech,{previousMemory:beforeState.systemCompanion?.dialogueMemory||[]});
      renderHud();if(!dom.worldDrawer.hidden)renderDrawer(activeDrawer);
      await committedReveal;committedReveal=null;
      transcript.push({
        input: serialized, speech: playerTurn.speech, action: playerTurn.action,
        blocks: result.blocks, summary: result.turn?.summary || '', at: formatClock(state), turn: state.memory.turnCount,
        provider: result.turn?.provider || '', model: result.turn?.model || ''
      });
      transcript = transcript.slice(-240);
      if(state.transactionJournal){
        const message='变化已生效并保存，行记待恢复。';
        dom.systemLine.textContent=message;showToast(message);renderAll({suggestions:getAvailableActions(state)});
        return true;
      }
      const diagnostics = result.turn?.diagnostics;
      const engineFallback=['ENGINE_OPEN_LAW','ENGINE_OPEN_INPUT'].includes(diagnostics?.code);
      experience.showEvents(beforeState,state);
      if (checkpointSaved) showToast('自动命簿已更新');
      audioEngine.sfx(state.story.flags?.playerDead ? 'death' : Number(state.director?.dangerClocks?.zhaoPursuit || 0) >= 3 ? 'danger' : 'turn');
      renderAll({ suggestions: state.story.flags?.playerDead ? [] : getAvailableActions(state) });
      const sticky = aiClient.loadSticky(state.journeyId);
      dom.systemLine.textContent = diagnostics?.code==='ENGINE_OPEN_LAW'
        ? '敕令已写入世界记录，可继续行动。'
        : diagnostics?.code==='ENGINE_OPEN_INPUT'
        ? '本回合由命簿直接结算，可继续行动。'
        : diagnostics?.degraded
        ? '本回合使用命簿有限回应 · AI 未生成有效叙事，详见系统提示'
        : result.turn?.cloudAssist
        ? `命簿已续 · 本回合使用 ${V31_PROVIDER_DEFAULTS[result.turn.provider]?.label || result.turn.provider} 云端辅助`
        : statement
        ? '敕令已结算，变化已写入命簿。'
        : sticky?.provider
        ? `命簿已续 · ${V31_PROVIDER_DEFAULTS[sticky.provider]?.label || sticky.provider}`
        : 'AI 与游戏规则已同步。';
      if(aftermathWork()){
        dom.systemLine.textContent+=engineFallback?' 人物回应可稍后接续。':' 人物回应将接续。';
        if(!engineFallback)aftermathTimer=setTimeout(()=>resumePendingAftermath(),400);
      }
      return true;
    }

    // Keep the acknowledged cloud job and its raw draft together until the
    // player or the front-end waiting limit requests ledger settlement.
    if(statement&&pendingTurns.read(state)?.id===pending.id&&(result.code==='AI_QUEUE_PENDING'||result.status===429&&result.code!=='AI_INPUT_BUDGET')){
      pendingTurns.markQueued(state,pending.id);
      turnFlow.fail();lawQueue.schedule();dom.systemLine.textContent='敕令正在排队，等待过久时命簿会接手结算。';renderSystemDock();return 'queued';
    }
    const terminal=result.terminalJob||['AI_REALITY_PLAN_PENDING','AI_NARRATIVE_INVALID','AI_AUTH_FAILED','AI_NOT_CONFIGURED','AI_MODEL_UNAVAILABLE','AI_INPUT_BUDGET','AI_BODY_TOO_LARGE'].includes(result.code);
    if(terminal&&!statement)pendingTurns.clear();
    throw Object.assign(new Error(result.error || '本回合尚未完成。'),{code:result.code,terminal});
  } catch (error) {
    const message = String(error?.message || 'Groq 暂时没有生成可提交的叙事。');
    if(committedTurn){showToast('命簿已保存，画面或后续回应待恢复。');return true;}
    turnFlow.fail();
    if(statement&&pending&&pendingTurns.read(state)?.id!==pending.id)return false;
    if(statement&&pending)pendingTurns.pause(state,pending.id,message,{retryWithNewId:Boolean(error.terminal)});
    dom.systemLine.textContent = statement ? `敕令尚未生效。${message}` : `回合未提交：${message} · 输入与世界保持原样。`;
    showToast(message);
    renderSystemDock();
    audioEngine.sfx('danger');
    return {code:error.code,error:message};
  } finally {
    committedReveal=null;
    turnBusy = false;
    activeTurnController=null;
    activeLawId=null;
    experience.pendingSpeech('');
    renderSystemDock();
    const dead = Boolean(state?.story?.flags?.playerDead||state?.astraWorld?.terminal?.ended||(!state?.astraWorld && state?.campaign?.status==='complete'));
    dom.sendButton.disabled = dead || turnFlow.state() !== 'idle';
    dom.speechInput.disabled = dead;
    dom.actionInput.disabled = dead;
    if(!dead&&dom.lawLayer.hidden)(dom.systemChatLayer.hidden?dom.speechInput:dom.systemInput).focus({preventScroll:true});
  }
}

async function enterGame(nextState, { resetLog = false, revealOpening = false } = {}) {
  if(turnBusy)return;
  interruptOptionalAftermath();
  if(!nextState.aiRoute){const old=aiClient.loadSticky(nextState.journeyId)?.provider||aiClient.loadSettings().mode||'groq';bindJourneyAi(nextState,old,aiClient.loadSettings().models?.[old]||'local');}
  aiClient.saveSettings({mode:nextState.aiRoute.provider,preferred:nextState.aiRoute.provider,models:{[nextState.aiRoute.provider]:nextState.aiRoute.model}});
  audioEngine.unlock();
  if(state?.journeyId!==nextState.journeyId){
    dom.lawInput.value='';dom.lawLayer.hidden=true;
    dom.speechInput.value='';dom.actionInput.value='';document.getElementById('actionDetails').open=false;
  }
  state = ensureV31Canon(nextState, 'ai');
  if(state.transactionJournal){try{state=await stateStore.recoverPendingTurn('ai',state,transcriptStore);}catch(error){showToast('上次结算已保存，行记恢复待重试：'+error.message);}}
  if (resetLog) {transcript = [];systemTranscript=[];}
  else await loadTranscript(state.journeyId);
  if(!state.transactionJournal)persist();
  const pending=pendingTurns.read(state);
  // Restore before revealing the composer. Restoring after the entrance
  // animation would erase a new draft typed while the panels were appearing.
  if(pending){
    dom.speechInput.value=pending.input.speech;
    dom.actionInput.value=pending.input.action;
    document.getElementById('actionDetails').open=Boolean(pending.input.action);
  }
  const showOpening=revealOpening&&transcript.length===1;
  if(showOpening)systemRevealEntries=[];
  if(showOpening)turnBusy=true;
  try{
    await experience.enter(()=>{dom.titleScreen.hidden=true;dom.gameShell.hidden=false;if(showOpening){experience.clear();dom.storyScroll.replaceChildren();}else rebuildStory();renderAll({suggestions:getAvailableActions(state)});});
    if(showOpening)await revealTurn(transcript[0].blocks||[],transcript[0].speech,{opening:true});
  }finally{if(showOpening){turnBusy=false;renderAll({suggestions:getAvailableActions(state)});}}
  refreshAiBadge();
  if(aftermathWork())aftermathTimer=setTimeout(()=>resumePendingAftermath(),0);
  if(pending){
   if(isPendingLaw(pending)){
     if(!pending.paused)lawQueue.schedule();
     dom.systemLine.textContent=pending.paused?`上次敕令尚未生效，原文已恢复。${pending.error||''}`:'上次敕令已恢复，正在自动衔接。';
   }
   else dom.systemLine.textContent='上次等待的原话已恢复；落笔会继续同一云端请求。';}
  if (!state.story.flags?.playerDead) dom.speechInput.focus();
}

function selectJourneyProvider(){
 return new Promise(resolve=>{const layer=node('div','ai-layer');layer.style.cssText='position:fixed;inset:0;z-index:2000;display:grid;place-items:center;background:#020b12dd';const panel=node('section','ai-panel');panel.style.cssText='max-width:540px;padding:32px;border:1px solid #c9ad6a;background:#0b202b;color:#f6e8bf';panel.append(node('h2','','选择此世的叙事 AI'),node('p','','供应商随命簿保存。AI 暂时不可用时，命簿仍可处理游戏回合。'));
 for(const [id,p]of Object.entries(JOURNEY_PROVIDERS)){const b=node('button','gold-button',p.label);b.dataset.journeyProvider=id;b.style.cssText='display:block;width:100%;margin:16px 0;padding:18px';b.onclick=()=>{layer.remove();resolve(id);};panel.append(b);}
 const cancel=node('button','','返回');cancel.onclick=()=>{layer.remove();resolve(null);};panel.append(cancel);layer.append(panel);document.body.append(layer);});
}
async function startNew() {
  if (turnBusy || menuBusy || saveUI?.isBusy()) return;
  menuBusy = true;
  try {
    const choice=await selectJourneyProvider();if(!choice)return;
    aiClient.saveSettings({mode:choice,preferred:choice,models:{[choice]:JOURNEY_PROVIDERS[choice].model}});
    if (safeLoad() && !(await experience.confirmNew())) return;
    const opening = createAstraOpening(ensureV31Canon(createMainStoryState('顾长生'), 'ai'));
    const fresh=opening.state;
    bindJourneyAi(fresh,choice);
    await transcriptStore.appendTurn(fresh.journeyId,opening.turn);
    await saveSession.begin(fresh);
    await enterGame(fresh,{revealOpening:true});
    if (state?.journeyId === fresh.journeyId) showToast('新的一世，已落入命簿。');
  } finally { menuBusy = false; }
}

function returnTitle() {
  if (turnBusy) {showToast('这一回合正在落笔，请稍候'); return;}
  interruptOptionalAftermath();
  experience.skip();
  experience.audio.setScene('title');
  state=null;
  dom.gameShell.hidden = true;
  dom.titleScreen.hidden = false;
  experience.menu();
  const saved = safeLoad();
  dom.continueJourneyButton.hidden = !saved;
}

async function exitGame() {
  try {
    if (typeof window.nativeAction === 'function') {
      await window.nativeAction('close',{confirmed:true});
      return;
    }
  } catch (error) {
    showToast('退出失败：' + error.message);
    return;
  }
  // Browser fallback cannot always close a tab it did not open. Make the exit
  // action visible and deterministic instead of trapping the player silently.
  try { window.close(); } catch {}
  showToast('浏览器后备模式：请关闭此标签页退出游戏');
}

let systemReturnFocus=null;
function setSystemLayer(open) {
  if(open===!dom.systemChatLayer.hidden)return;
  dom.systemChatLayer.hidden = !open;
  if (open) {
    systemReturnFocus=document.activeElement;
    renderSystemArchive();
    dom.systemInput.focus();
  }else{
    systemReturnFocus?.focus({preventScroll:true});
    systemReturnFocus=null;
  }
}

function systemArchive(turns){return turns.slice(-100).flatMap(t=>t.kind==='system'?[...(t.userText?[{role:'player',text:t.userText}]:[]),{role:'system',text:(t.blocks||[]).map(b=>b.text).join('\n')}]:
 (t.blocks||[]).filter(b=>b.type==='sys').map(b=>({role:'system',text:b.text}))); }
function renderSystemArchive(){renderSystemMessages(dom.systemChatResponse,100);renderSystemActions();}

async function submitSystemChat() {
  if (!state || turnBusy || saveUI?.isBusy() || experience.isWriting()) return;
  const activeInput = !dom.systemChatLayer.hidden ? dom.systemInput?.value : dom.systemDockInput?.value;
  const input = String(activeInput).trim();
  if (!input) return;
  interruptOptionalAftermath();
  turnBusy = true;
  const beforeDay = state.story.day;
  const beforeMinute = state.story.minuteOfDay;
  if (dom.sendSystemButton) dom.sendSystemButton.disabled = true;
  if (dom.systemDockSend) dom.systemDockSend.disabled = true;
  if (dom.systemChatResponse){paintedSystemMessages.delete(dom.systemChatResponse);dom.systemChatResponse.textContent='系统正在回应…';}
  if (dom.systemDockInput) dom.systemDockInput.disabled = true;
  renderSystemDock();
  try {
    if(state.transactionJournal)state=ensureV31Canon(await stateStore.recoverPendingTurn('ai',state,transcriptStore),'ai');
    const result = await aiRunner.runSystem({
      state,
      input,
      settings: runnerSettings()
    });
    if (!result.ok) throw new Error(result.error || '系统暂时没有回应');
    state = ensureV31Canon(result.state, 'ai');
    if (state.story.day !== beforeDay || state.story.minuteOfDay !== beforeMinute) {
      throw new Error('系统对话不得推进现实时间');
    }
    persist();
    const answerText = (result.blocks || []).map(block => block.text).join('\n') || '系统没有更多补充。';
    // A companion exchange has no world revision/time change, but is still a
    // durable checkpoint. Do not overwrite the currently selected manual slot.
    try{await saveSession.checkpoint(state);}catch(error){showToast('系统对话已保存在浏览器，云端同步待恢复：'+error.message);}
    try{localStorage.removeItem('luoxian_cloud_request:'+result.turn.id);}catch{}
    try{systemTranscript=systemArchive(await transcriptStore.allTurns(state.journeyId));}catch{systemTranscript.push({role:'player',text:input},{role:'system',text:answerText});}
    renderSystemArchive();
    if (dom.systemInput) dom.systemInput.value = '';
    if (dom.systemDockInput) dom.systemDockInput.value = '';
    audioEngine.sfx('system');
    renderSystemDock();
  } catch (error) {
    const failureText = `系统暂未回应：${error.message || '连接失败'}。原话已保留，世界时间未推进。`;
    if (dom.systemChatResponse) dom.systemChatResponse.textContent = failureText;
    showToast(failureText);
    renderSystemDock();
  } finally {
    turnBusy = false;
    if (dom.sendSystemButton) dom.sendSystemButton.disabled = false;
    if (dom.systemDockSend) dom.systemDockSend.disabled = false;
    if (dom.systemDockInput) { dom.systemDockInput.disabled = false; dom.systemDockInput.focus(); }
  }
}


function setLawLayer(open,{discard=false}={}) {
  dom.lawLayer.hidden = !open;
  if (open) {
    const pending=pendingTurns.read(state);
    const restoringDraft=!dom.lawInput.value&&pending?.paused&&pending.input.invocation;
    if(restoringDraft)dom.lawInput.value=pending.input.action.replace(/^言出法随\s*[:：]/u,'');
    updateLawCostHint();
    if(pending?.paused&&pending.input.invocation&&pending.input.action===`言出法随：${dom.lawInput.value}`&&pending.error)
      dom.lawCostHint.textContent=pending.error;
    dom.lawInput.focus();
  } else if(discard) {
    dom.lawInput.value = '';
    const pending=pendingTurns.read(state);
    if(pending?.paused&&pending.input.invocation){
      if(dom.actionInput.value===pending.input.action)dom.actionInput.value='';
      pendingTurns.clear();
      dom.systemLine.textContent='敕令草稿已收回。';
      renderSystemDock();
    }
  }
  if(!open)dom.lawInvokeButton.focus({preventScroll:true});
}

function estimateLawScale(text) {
  const value = String(text || '').trim();
  if (!value) return '未写下愿望';
  if (/天道|世界|所有|一切|永远|不死|无敌|渡劫|飞升|复活所有|改变世界/u.test(value)) return '天命级 · 最高因果代价区间';
  if (/复活|元婴|化神|渡劫|逆转|无限|永生|不灭/u.test(value)) return '逆命级 · 高因果代价区间';
  if (/筑基|结丹|金丹|突破|瞬移|传送|成为|治好|恢复/u.test(value)) return '重愿级 · 中等因果代价区间';
  return '凡愿级 · 轻微因果代价区间';
}

function updateLawCostHint() {
  const wish=dom.lawInput.value;
  const error=validateExactPlayerInput({action:`言出法随：${wish}`});
  dom.lawInput.setAttribute('aria-invalid',String(Boolean(error)));
  dom.lawCostHint.textContent=error||(wish.trim()?estimateLawScale(wish)+' · 以命簿实际结算为准':`单次约 ${MAX_EXACT_PLAYER_INPUT_CHARS/10000} 万字。可分段列出对象和结果。`);
  return error;
}

async function submitLaw() {
  if (!state||dom.lawSubmitButton.disabled) return;
  if(turnBusy&&!committedReveal){dom.lawCostHint.textContent='上一回合尚在等待；这道敕令已保留，待完成或停止等待后可发动。';return;}
  const wish = dom.lawInput.value;
  if (!wish.trim()) {
    dom.lawCostHint.textContent = '先写下你要此世实现的结果。';
    dom.lawInput.focus();
    return;
  }
  if(updateLawCostHint()){dom.lawInput.focus();return;}
  audioEngine.unlock();
  audioEngine.sfx('law');
  dom.lawSubmitButton.disabled = true;
  dom.lawCostHint.textContent = estimateLawScale(wish) + ' · 正在敕令世界…';
  dom.lawLayer.hidden=true;
  try {
    const result=await submitTurn({ speech: '', action: `言出法随：${wish}`,invocation:true });
    if(result===true||result==='queued')dom.lawInput.value='';
    else if(result!==false){
      dom.lawLayer.hidden=false;
      dom.lawCostHint.textContent=result?.error||'敕令尚未提交，原文已保留。';
      dom.lawInput.focus();
    }
  } finally {
    dom.lawSubmitButton.disabled = false;
  }
}

function installLawDust() {
  const holder = dom.lawInvokeButton?.querySelector('.law-dust');
  if (!holder) return;
  holder.replaceChildren();
  const count = lowSpecUI ? 5 : 11;
  for (let i = 0; i < count; i++) {
    const mote = node('i', 'law-dust-mote', '✦');
    mote.style.setProperty('--x', `${(i * 17 + 9) % 112 - 6}px`);
    mote.style.setProperty('--delay', `${-(i * .43)}s`);
    mote.style.setProperty('--dur', `${2.6 + (i % 5) * .5}s`);
    holder.append(mote);
  }
}

function installPetals() {
  dom.petalField.replaceChildren();
  const count = lowSpecUI ? 10 : (matchMedia('(max-width: 700px)').matches ? 16 : 30);
  for (let i = 0; i < count; i++) {
    const petal = node('i', 'petal');
    petal.style.left = `${(i * 37 + 11) % 101}%`;
    petal.style.setProperty('--fall', `${9 + (i % 8) * 1.3}s`);
    petal.style.setProperty('--delay', `${-(i % 13) * .9}s`);
    petal.style.setProperty('--drift', `${30 + (i % 7) * 17}px`);
    petal.style.setProperty('--rot', `${i * 29}deg`);
    petal.style.transform = `scale(${.55 + (i % 5) * .12})`;
    dom.petalField.append(petal);
  }
}

async function refreshAiBadge() {
  const journey = state;
  const previousStatus = dom.systemLine.textContent;
  try {
    const info = await aiClient.status(true);
    if(state!==journey||turnBusy||dom.systemLine.textContent!==previousStatus)return info;
    const settings = aiClient.loadSettings();
    const rawSticky = state ? aiClient.loadSticky(state.journeyId) : null;
    const sticky = rawSticky?.provider === 'local' && !['local','hybrid-assist'].includes(settings.mode) ? null : rawSticky;
    const provider = sticky?.provider || settings.mode;
    const local = provider==='local'||provider==='hybrid-assist';
    const available = local ? info.local?.modelInstalled&&info.local?.runtimeInstalled : info.cloud?.configured?.[provider]&&settings.models?.[provider];
    if(!available){
      dom.systemLine.textContent='叙事 AI 暂未就绪。可以继续游戏，或在 AI 设置中检查连接。';
    } else if (sticky?.provider) {
      dom.systemLine.textContent = `叙事 AI：${V31_PROVIDER_DEFAULTS[sticky.provider]?.label || sticky.provider}${sticky.reason === 'cloud-assist' || sticky.reason === 'hybrid-assist' ? ' · 云端辅助已使用' : ' · 路由已固定'}`;
    } else if (['local','hybrid-assist'].includes(settings.mode)) {
      dom.systemLine.textContent = '本地叙事 AI 已就绪。';
    } else {
      dom.systemLine.textContent = `叙事 AI：${V31_PROVIDER_DEFAULTS[provider]?.label || provider} · 世界由命簿结算`;
    }
    return info;
  } catch {
    return null;
  }
}

function installAiSettingsPanel() {
  const top = document.querySelector('.top-actions');
  const button = node('button', 'icon-btn ai-config-button', 'AI');
  button.type = 'button';
  button.title = 'AI 路由与模型';
  top?.prepend(button);

  const layer = node('div', 'ai-config-layer');
  layer.hidden = true;
  layer.innerHTML = `
    <section class="ai-config-card">
      <header><div><small>BETA V4.2 · WORLD ENGINE</small><h2>叙事 AI 设置</h2></div><button type="button" class="ai-close">×</button></header>
      <p class="ai-explain">默认使用 Groq 云端叙事；世界时间、数值、任务与记忆由引擎保存。额度繁忙时排队继续，可保留原话停止等待。</p>
      <label class="ai-field"><span>运行模式</span><select id="v31AiMode">
        <option value="local">本地均衡 · 不用云端</option>
        <option value="hybrid-assist">混合辅助 · 本地优先</option>
        <option value="groq">Groq · 仅云端</option>
        <option value="gemini">Gemini Fixed</option>
        <option value="tokenharbor">Token Harbor Fixed</option>
        <option value="openai">OpenAI Fixed</option>
        <option value="openrouter">OpenRouter Fixed</option>
        <option value="mistral">Mistral Fixed</option>
        <option value="siliconflow">SiliconFlow Fixed</option>
        <option value="custom">Custom OpenAI-Compatible</option>
      </select></label>
      <div class="ai-grid">
        <label class="ai-field"><span>首选外部 AI</span><select id="v31AiPreferred">
          <option value="groq">Groq</option><option value="gemini">Gemini</option><option value="tokenharbor">Token Harbor</option>
          <option value="openai">OpenAI</option><option value="openrouter">OpenRouter</option><option value="mistral">Mistral</option><option value="siliconflow">SiliconFlow</option>
        </select></label>
        <label class="ai-field"><span>模型名称</span><input id="v31AiModel" placeholder="可输入供应商任意模型 ID"></label>
      </div>
      <label class="ai-field custom-url" hidden><span>Custom Base URL</span><input id="v31AiBase" placeholder="https://example.com/v1"></label>
      <section class="ai-credential">
        <div><b>${window.lxCloud?'云端 AI 与个人 Groq Key':'本机加密 API Key'}</b><small id="v31AiCredentialState">读取状态中…</small></div>
        <a href="https://console.groq.com/keys" target="_blank" rel="noopener noreferrer">登录 Groq · 获取自己的 API Key</a>
        <input id="v31AiKey" type="password" autocomplete="off" placeholder="只在这里输入一次；不会写入游戏存档或 ZIP">
        <div class="ai-actions"><button type="button" id="v31AiSaveKey">${window.lxCloud?'保存自己的 Key':'加密保存 Key'}</button><button type="button" id="v31AiTest">测试连接</button><button type="button" id="v31AiClear">${window.lxCloud?'恢复默认 Key':'清除 Key'}</button></div>
      </section>
      <section class="ai-local-status" id="v31AiLocal">本地 AI 状态读取中…</section>
      <footer><button type="button" id="v31AiApply">保存路由设置</button></footer>
    </section>`;
  document.body.append(layer);

  const q = (id) => layer.querySelector('#' + id);
  const mode = q('v31AiMode');
  const preferred = q('v31AiPreferred');
  const model = q('v31AiModel');
  const base = q('v31AiBase');
  const key = q('v31AiKey');
  const credentialState = q('v31AiCredentialState');
  const localState = q('v31AiLocal');
  const customUrl = layer.querySelector('.custom-url');
  if(window.lxCloud){
    for(const select of [mode,preferred])for(const option of [...select.options])if(!['groq','gemini'].includes(option.value))option.remove();
    localState.hidden=true;preferred.closest('label').hidden=true;
  }

  const selectedProvider = () => mode.value === 'hybrid-assist' ? 'local' : mode.value === 'auto-stable' ? preferred.value : mode.value;
  const credentialProvider = () => mode.value === 'hybrid-assist' ? preferred.value : selectedProvider();

  function syncModel() {
    const settings = aiClient.loadSettings();
    const provider = selectedProvider();
    model.value = settings.models?.[provider] || V31_PROVIDER_DEFAULTS[provider]?.model || '';
    base.value = settings.customBaseUrl || '';
    customUrl.hidden = provider !== 'custom';
  }

  async function refreshPanelStatus() {
    const info = await aiClient.status(true).catch(() => null);
    const provider = selectedProvider();
    const credential = credentialProvider();
    const configured = provider === 'local' ? true : Boolean(info?.cloud?.configured?.[provider]);
    credentialState.textContent = mode.value === 'hybrid-assist'
      ? `本地无需 Key；辅助 ${V31_PROVIDER_DEFAULTS[credential]?.label || credential} ${info?.cloud?.configured?.[credential] ? '已配置' : '尚未配置'}`
      : provider === 'local' ? '本地模型无需 API Key'
      : configured ? (window.lxCloud?'云端 AI 已配置；可以使用默认 Key 或自己的 Groq Key':'已安全保存于 Windows 当前用户 DPAPI') : '尚未配置';
    localState.textContent = info?.local?.modelInstalled && info?.local?.runtimeInstalled
      ? `本地 AI：已安装 · ${info.local.profileLabel || 'Qwen'} · ${info.local.contextSize || '?'} ctx · ${info.local.threads || '?'} threads`
      : '本地 AI：组件尚未就绪；云端模式不受影响';
  }

  async function open() {
    if(state?.aiRoute)aiClient.saveSettings({mode:state.aiRoute.provider,preferred:state.aiRoute.provider,models:{[state.aiRoute.provider]:state.aiRoute.model}});
    const settings = aiClient.loadSettings();
    mode.value = settings.mode || 'groq';
    preferred.value = settings.preferred || 'groq';
    syncModel();
    mode.disabled=Boolean(state?.aiRoute);preferred.disabled=Boolean(state?.aiRoute);model.readOnly=Boolean(state?.aiRoute);
    const link=layer.querySelector('a[href*="console.groq"]');if(link){link.href=mode.value==='gemini'?'https://aistudio.google.com/apikey':'https://console.groq.com/keys';link.textContent=mode.value==='gemini'?'登录 Google AI Studio · 获取自己的 Key':'登录 Groq · 获取自己的 API Key';}
    key.value = '';
    layer.hidden = false;
    await refreshPanelStatus();
  }
  function close() { layer.hidden = true; }

  button.addEventListener('click', open);
  window.addEventListener('lx:open-ai', open);
  layer.querySelector('.ai-close').addEventListener('click', close);
  layer.addEventListener('click', (event) => { if (event.target === layer) close(); });
  mode.addEventListener('change', () => { syncModel(); refreshPanelStatus(); });
  preferred.addEventListener('change', () => { syncModel(); refreshPanelStatus(); });

  q('v31AiApply').addEventListener('click', () => {
    const settings = aiClient.loadSettings();
    const provider = selectedProvider();
    if(state?.aiRoute&&provider!==state.aiRoute.provider)return showToast('此旅程AI已固定，更换请重新启程。');
    const models = { ...settings.models, [provider]: model.value.trim() };
    aiClient.saveSettings({
      mode: mode.value,
      preferred: preferred.value,
      models,
      customBaseUrl: base.value.trim()
    });
    if (state) aiClient.pin(state.journeyId, provider === 'local' ? 'local' : provider, 'user-choice');
    showToast('AI 路由设置已保存');
    refreshAiBadge();
    close();
  });

  q('v31AiSaveKey').addEventListener('click', async () => {
    const provider = credentialProvider();
    if (provider === 'local') return showToast('本地 AI 不需要 Key');
    if (!key.value.trim()) return showToast('请输入 API Key');
    try {
      await aiClient.saveCredential(provider, key.value.trim());
      key.value = '';
      await refreshPanelStatus();
      q('v31AiApply').click();
      showToast('Key 和当前模型设置已保存');
    } catch (error) { showToast('保存失败：' + error.message); }
  });

  q('v31AiClear').addEventListener('click', async () => {
    const provider = credentialProvider();
    if (provider === 'local') return;
    try {
      await aiClient.clearCredential(provider);
      key.value = '';
      await refreshPanelStatus();
      showToast(window.lxCloud?'已恢复默认测试 Key':'已清除这个供应商的 Key');
    } catch (error) { showToast('清除失败：' + error.message); }
  });

  q('v31AiTest').addEventListener('click', async () => {
    const provider = selectedProvider();
    if (provider === 'local') {
      try {
        const response = await fetch('/api/ai/generate', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ task:'narrate', messages:[{role:'user',content:'只回复：本地AI正常'}], maxTokens:24, temperature:0 })
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        showToast('本地 AI 连接成功');
        await refreshPanelStatus();
      } catch (error) { showToast('本地 AI 测试失败：' + error.message); }
      return;
    }
    try {
      await aiClient.testProvider(provider, model.value.trim(), base.value.trim());
      showToast((V31_PROVIDER_DEFAULTS[provider]?.label || provider) + ' 连接成功');
    } catch (error) { showToast('连接失败：' + error.message); }
  });
}

dom.newJourneyButton.addEventListener('click', startNew);
dom.continueJourneyButton.addEventListener('click', async () => {
  if(menuBusy||turnBusy)return;menuBusy=true;try{const saved=await saveSession.load(null);await enterGame(saved);}catch(e){showToast(e.message);}finally{menuBusy=false;}
});
dom.exitGameButton.addEventListener('click',()=>saveUI.exit('close'));
dom.titleButton.addEventListener('click',()=>saveUI.exit('title'));
dom.saveButton.addEventListener('click',()=>saveUI.open());
$('loadJourneyButton').onclick=()=>saveUI.open();
dom.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submitTurn({ speech: dom.speechInput.value, action: dom.actionInput.value });
});
for (const field of [dom.speechInput, dom.actionInput]) {
  field.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      dom.composer.requestSubmit();
    }
  });
}
dom.systemChatButton?.addEventListener('click', () => setSystemLayer(true));
document.getElementById('expandSystem')?.addEventListener('click',()=>setSystemLayer(true));
dom.systemDockSend?.addEventListener('click', submitSystemChat);
dom.systemDockInput?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitSystemChat(); }
});
dom.closeSystemChat?.addEventListener('click', () => setSystemLayer(false));
dom.systemChatLayer?.addEventListener('click', (event) => { if (event.target === dom.systemChatLayer) setSystemLayer(false); });
dom.sendSystemButton?.addEventListener('click', submitSystemChat);
dom.systemInput?.addEventListener('keydown', (event) => {
  if(event.isComposing||event.keyCode===229)return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitSystemChat();
  }
});
dom.lawInvokeButton.addEventListener('click', () => setLawLayer(true));
dom.lawCloseButton.addEventListener('click', () => setLawLayer(false));
dom.lawCancelButton.addEventListener('click', () => setLawLayer(false,{discard:true}));
dom.lawLayer.addEventListener('click', (event) => { if (event.target === dom.lawLayer) setLawLayer(false); });
dom.lawSubmitButton.addEventListener('click', submitLaw);
dom.lawInput.addEventListener('input', updateLawCostHint);
dom.lawInput.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitLaw();
  }
});
document.addEventListener('keydown',event=>{
  const law=!dom.lawLayer.hidden;
  const layer=law?dom.lawLayer:!dom.systemChatLayer.hidden?dom.systemChatLayer:null;
  if(!layer||event.isComposing||event.keyCode===229)return;
  if(event.key==='Escape'){
    event.preventDefault();event.stopImmediatePropagation();
    if(law)setLawLayer(false);else setSystemLayer(false);
  }
  if(event.key==='Tab'){
    const fields=[...layer.querySelectorAll('button:not([disabled]), textarea:not([disabled]), [tabindex="0"]')].filter(field=>field.getClientRects().length);
    if(!fields.length)return;
    const first=fields[0],last=fields.at(-1),current=document.activeElement;
    if(event.shiftKey&&(current===first||!layer.contains(current))){event.preventDefault();last.focus();}
    else if(!event.shiftKey&&(current===last||!layer.contains(current))){event.preventDefault();first.focus();}
  }
},true);
for (const button of document.querySelectorAll('[data-panel]')) button.addEventListener('click', () => openDrawer(button.dataset.panel));
for (const button of document.querySelectorAll('[data-drawer-tab]')) button.addEventListener('click', () => renderDrawer(button.dataset.drawerTab));
dom.closeDrawer.addEventListener('click', closeDrawer);
dom.drawerBackdrop.addEventListener('click', closeDrawer);

dom.audioButton?.addEventListener('click', async () => {
  await audioEngine.unlock();
  const enabled = audioEngine.setEnabled(!audioEngine.isEnabled());
  dom.audioButton.classList.toggle('muted', !enabled);
  dom.audioButton.querySelector('span').textContent = enabled ? '音' : '静';
  showToast(enabled ? '背景音乐与音效已开启' : '声音已关闭');
});
document.addEventListener('pointerdown', () => audioEngine.unlock(), { once: true, passive: true });
if (dom.audioButton && !audioEngine.isEnabled()) {
  dom.audioButton.classList.add('muted');
  dom.audioButton.querySelector('span').textContent = '静';
}

installPetals();
installLawDust();
installAiSettingsPanel();
experience = createExperience({aiClient,onAiSettings:()=>window.dispatchEvent(new Event('lx:open-ai')),onTitle:returnTitle,onReady:async()=>{await saveSession.initialize();dom.continueJourneyButton.hidden=!safeLoad();},
  onExport:async()=>{
    const current=state||safeLoad();if(!current)throw new Error('尚无可以导出的旅程。');if(turnBusy)throw new Error('请等待当前回合写入。');
    const blob=await stateStore.exportJourney('ai',current,transcriptStore);const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='落仙-命簿-'+new Date().toISOString().slice(0,10)+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
  },
  onImport:async(file)=>{
    if(turnBusy)throw new Error('请等待当前回合写入。');if(file.size>64*1024*1024)throw new Error('命簿超过 64 MiB，请保留原档案。');
    if(safeLoad()&&!(await experience.confirmNew()))throw new Error('已取消导入。');
    const imported=await stateStore.importJourney('ai',file,transcriptStore);await saveSession.begin(imported);await enterGame(imported);
  }
});
$('titleSettingsButton').onclick=()=>experience.openSettings();
$('gameSettingsButton').onclick=()=>experience.openSettings();
window.addEventListener('lx-open-settings',()=>experience.openSettings('ai'));
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)lawQueue.schedule();
  if(!document.hidden&&aftermathWork()&&!turnBusy&&!dom.gameShell.hidden)
    aftermathTimer=setTimeout(()=>resumePendingAftermath(),0);
});
const savedAtLoad = safeLoad();
dom.continueJourneyButton.hidden = !savedAtLoad;

saveUI=createSaveUI({session:saveSession,stateStore,getState:()=>dom.gameShell.hidden?null:state,isBusy:()=>turnBusy||menuBusy||experience.isWriting()||experience.isTransitioning(),onLoad:enterGame,onLeave:async target=>{if(target==='close')await exitGame();else returnTitle();},toast:showToast});
window.addEventListener('lx:close-request',()=>saveUI.exit('close'));
if(window.lxNative)window.nativeAction('close-guard').catch(()=>{});
