// A bounded, read-only view of the authoritative world for one narration turn.
import { realmRules, effectiveRealmCap, realmLabel } from './astra-rules.js';
import { sceneAffordances } from './astra-affordances.js';
import {storyView} from './astra-story.js';
import { OPEN_LAW_AUTHOR_RULE, recallOpenRealityLaws } from './astra-open-law.js';
import { characterVoiceCue } from './astra-narrative-style.js';
const list = value => Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [];
const text = (value, max = 160) => String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const idOf = value => typeof value === 'string' ? value : value?.id ?? value?.locationId ?? '';
const status = value => value?.status ?? value?.lifeState ?? value?.state ?? 'alive';
const active = value => value?.alive !== false && !['dead', 'deceased', 'destroyed', 'erased', 'missing'].includes(String(status(value)).toLowerCase());
const locationOf = value => value?.locationId ?? value?.targetLocationId ?? value?.location ?? value?.at ?? '';
const knownBy = value => list(value?.knownBy ?? value?.knownByIds ?? value?.knownByActorIds).map(idOf);
const boundedValue = (value, depth = 0) => {
  if (typeof value === 'string') return text(value, 160);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 2 || value == null) return null;
  if (Array.isArray(value)) return value.slice(0, 8).map(entry => boundedValue(entry, depth + 1));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 8)
    .map(([key, entry]) => [text(key, 48), boundedValue(entry, depth + 1)]));
  return null;
};
const compact = (value, fields, limits = {}) => Object.fromEntries(fields
  .filter(key => value?.[key] !== undefined)
  .map(key => [key, typeof value[key] === 'string' ? text(value[key], limits[key] ?? 160) : boundedValue(value[key])]));

// Keep the newest facts, then add older facts that overlap the player's
// question. This uses local state only and does not spend a model request.
function recall(items, query, limit, describe, preferMatching = false) {
  const rows = list(items);
  const recentStart = Math.max(0, rows.length - Math.ceil(limit / 2));
  const recent = rows.slice(recentStart);
  const phrases = [...String(query).matchAll(/[\p{Script=Han}]{2,}/gu)].map(match => match[0]);
  const grams = [...new Set(phrases.flatMap(phrase => Array.from({ length: phrase.length - 1 }, (_, i) => phrase.slice(i, i + 2))))];
  if (!grams.length) return rows.slice(-limit);
  const affinity = entry => {
    const value = String(describe(entry) || '');
    if (entry?.source === 'player-speech' && value.includes(query.slice(0,120))) return 0;
    return grams.filter(gram => value.includes(gram)).length;
  };
  const older = rows.slice(0, recentStart).map((entry, index) => ({ entry, index, score: affinity(entry) })).filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, limit - recent.length).map(hit => hit.entry);
  const selected = [...recent, ...older];
  if (!preferMatching) return selected;
  const best = selected.map((entry, index) => ({ index, score: affinity(entry) })).sort((a, b) => b.score - a.score || a.index - b.index)[0];
  if (best?.score && best.index > 0) selected.unshift(...selected.splice(best.index, 1));
  return selected;
}

const RULES = [
  'Engine state is authoritative. Narrate only facts supported by this packet.',
  'Only present, living NPCs may speak; each NPC may use only its listed knowledge.',
  'Do not create items, skills, travel, time changes, quest changes, or resurrection from prose.',
  'Due events resolve at their Engine time. Terminal world state is absorbing.'
];

function edgeEnds(edge) {
  if (Array.isArray(edge)) return [idOf(edge[0]), idOf(edge[1])];
  return [idOf(edge?.from ?? edge?.a ?? edge?.source), idOf(edge?.to ?? edge?.b ?? edge?.target)];
}

function relevant(entry, locationId, input, npcIds) {
  const place = locationOf(entry);
  const actors = list(entry?.actors ?? entry?.actorIds).map(idOf);
  const summary = text(entry?.summary ?? entry?.text ?? entry?.title, 240);
  return place === locationId || actors.some(id => npcIds.includes(id)) || (summary && input.includes(summary.slice(0, 8)));
}

/** Compile at most a few local facts from a schema-6 state. This never mutates state. */
export function compileAstraContext(state, input, recentTurns = [], options = {}) {
  const world = state?.astraWorld ?? state?.world ?? state ?? {};
  const minute = Number.isFinite(Number(world.minute)) ? Number(world.minute) : 0;
  const player = world.player ?? {};
  const query = text(input, 3200);
  const refScore=(entry,extra=[])=>[entry?.id,entry?.name,entry?.title,...extra]
    .filter(label=>typeof label==='string'&&label.length>=2&&query.includes(label)).reduce((sum,label)=>sum+label.length,0);
  const worldItems = list(world.items);
  const itemRefScore = item => refScore(item, [String(item.name || '').split('·')[0]]);
  const namedItems = new Set(worldItems.filter(item => itemRefScore(item) > 0).map(item => item.id));
  const recalling = /之前|刚才|记得|说过|答应|承诺|约定|上次|当时|过去/u.test(query);
  const locations = list(world.locations);
  const currentId = idOf(locationOf(player) || world.currentLocationId || state?.story?.location);
  const current = locations.find(loc => idOf(loc) === currentId || loc?.name === currentId) ?? { id: currentId, name: currentId };
  const locationId = idOf(current);
  const nearbyIds = new Set();
  const nearbyEdges = [];
  for (const edge of list(world.edges)) {
    const [from, to] = edgeEnds(edge);
    if (from === locationId && to) {
      nearbyIds.add(to);
      if (nearbyEdges.length < 12) nearbyEdges.push({ from, to,
        ...compact(edge, ['minutes', 'risk', 'kind', 'closed']) });
    }
  }
  const nearbyLocations = locations.filter(loc => nearbyIds.has(idOf(loc))).slice(0, 8)
    .map(loc => compact(loc, ['id', 'name', 'status', 'destroyed', 'closed', 'regionId', 'description'], { description: 100 }));
  const secrets = list(world.secrets);
  const npcs = list(world.characters ?? world.npcs).filter(npc => !player.travel && active(npc) && !npc.travel
    && (locationOf(npc) === locationId || locationOf(npc) === current?.name))
    .sort((a,b)=>refScore(b)-refScore(a)||Number(b.id===world.flags?.conversation?.npcId)-Number(a.id===world.flags?.conversation?.npcId)).slice(0, 8);
  const departing=options.conversation?.presentAtStart&&!player.travel?list(world.characters).filter(npc=>active(npc)
    &&npc.id===options.conversation.targetId&&npc.travel?.from===locationId):[];
  const npcIds = [...npcs,...departing].map(idOf);
  const openLaws = recallOpenRealityLaws(world, query, { locationId: player.travel ? null : locationId, npcIds });
  const describeNpc = npc => ({
    ...compact(npc, ['id', 'name', 'gender', 'personality', 'fears', 'role', 'occupation', 'cultivation', 'wealth', 'inventory', 'physicalCondition', 'factionId', 'homeId', 'alive', 'status', 'locationId', 'goal', 'goals', 'currentGoals', 'currentPlan', 'knownFactIds', 'knowledge', 'relationships'], { goal: 120 }),
    voiceCue: characterVoiceCue(npc),
    memories: recall((npc.memories||[]).filter(row=>!row?.storyId||world.simulation?.storyThreads?.[row.storyId]?.visibility!=='private'), query, recalling ? 12 : 4, x => typeof x === 'string' ? x : x?.summary ?? x?.text, true)
      .map(x => {
        if (typeof x === 'string') return text(x, 140);
        const belief = Object.values(world.simulation?.beliefs || {}).find(row => row.holderId === npc.id && row.eventId === x.eventId);
        return compact({ ...x, source: x.source || belief?.mode, confidence: x.confidence ?? belief?.confidence },
          ['id', 'eventId', 'summary', 'text', 'source', 'confidence'], { summary: 140, text: 140 });
      }),
    allowedSecrets: secrets.filter(secret => knownBy(secret).some(id => id === npc.id || id === npc.name))
      .slice(0, 4).map(secret => compact(secret, ['id', 'text', 'summary'], { text: 140, summary: 140 }))
  });
  const presentNpcs=npcs.map(describeNpc),departingNpcs=departing.map(npc=>({...describeNpc(npc),travel:structuredClone(npc.travel)}));
  const activeQuests = list(world.quests).filter(quest => ['active', 'available', 'mutated', 'in-progress', 'accepted'].includes(String(quest?.state ?? quest?.status)))
    .filter(quest => ['active', 'mutated'].includes(quest.state) || npcIds.includes(quest.giverId)
      || !locationOf(quest) || locationOf(quest) === locationId || query.includes(text(quest?.title ?? quest?.name, 60)))
    .sort((a,b)=>refScore(b)-refScore(a)||Number(b.giverId===world.flags?.conversation?.npcId)-Number(a.giverId===world.flags?.conversation?.npcId))
    .slice(0, 8).map(quest => ({ ...compact(quest, ['id', 'title', 'name', 'giverId', 'targetLocationId', 'primaryGoals', 'requiredCommitmentIds', 'rewardPending', 'state', 'status', 'stage', 'deadline', 'locationId', 'summary'], { summary: 120 }),
      ...(quest.condition ? {condition: structuredClone(quest.condition)} : {}) }));
  const dueEvents = list(world.eventQueue).filter(event => Number(event?.dueAt ?? event?.minute) <= minute)
    .sort((a, b) => Number(a.dueAt ?? a.minute) - Number(b.dueAt ?? b.minute)).slice(0, 8)
    .map(event => compact(event, ['id', 'type', 'dueAt', 'locationId', 'summary', 'payload'], { summary: 120 }));
  const history = recall(list(world.history).filter(entry => (entry?.playerWitnessed || entry?.public || entry?.visibleToPlayer)
    && (namedItems.has(entry.itemId) || relevant(entry, locationId, query, npcIds))
    && !['player_speech', 'open_reality_law'].includes(entry?.type)), query, 8,
  entry => [entry?.summary, world.items?.[entry.itemId]?.name].filter(Boolean).join(' '))
    .map(entry => compact(entry, ['id', 'timestamp', 'minute', 'type', 'actors', 'itemId', 'locationId', 'summary', 'worldImpact'], { summary: 160, worldImpact: 100 }));
  const rumors = list(world.rumors).filter(entry => knownBy(entry).some(id => npcIds.includes(id)) && relevant(entry, locationId, query, npcIds))
    .slice(-6).map(entry => compact(entry, ['id', 'text', 'summary', 'truthConfidence', 'sourceCredibility'], { text: 140, summary: 140 }));
  const memories = recall(list(world.memories ?? state?.memory?.episodes).filter(entry => relevant(entry, locationId, query, npcIds)),
    query, 6, entry => entry?.summary ?? entry?.text)
    .map(entry => compact(entry, ['id', 'summary', 'text', 'timestamp', 'locationId'], { summary: 140, text: 140 }));
  const turns = Array.isArray(recentTurns) ? recentTurns.filter(turn => turn?.kind !== 'system').slice(-6) : [];
  const numericFacts = [
    ...list(world.characters).filter(entity => entity.name && query.includes(entity.name)),
    ...list(world.factions).filter(entity => entity.name && query.includes(entity.name)),
    ...list(world.locations).filter(entity => entity.name && query.includes(entity.name))
  ].slice(0, 5).map(entity => compact(entity, ['id', 'name', 'alive', 'active', 'destroyed', 'wealth', 'power', 'stability', 'population', 'risk']));
  const packet = {
    systemRules: RULES, minute, input: query,
    clock: {day:Math.floor(minute/1440)+1,hour:Math.floor((minute%1440)/60),minute:minute%60,
      period:minute%1440<360?'夜晚':minute%1440<600?'清晨':minute%1440<1020?'白昼':minute%1440<1200?'黄昏':'夜晚'},
    cultivationRule: {
      globalMaximum: realmRules(world).globalMaximum,
      globalMaximumName: realmLabel(world, realmRules(world).globalMaximum),
      playerMaximum: effectiveRealmCap(world, player),
      playerMaximumName: realmLabel(world, effectiveRealmCap(world, player)),
      playerRealmName: realmLabel(world, player.cultivation?.realm || 'none')
    },
    location: compact(current, ['id', 'name', 'status', 'destroyed', 'closed', 'regionId', 'population', 'risk', 'description'], { description: 140 }),
    nearbyLocations, nearbyEdges,
    player: compact(player, ['id', 'name', 'gender', 'locationId', 'travel', 'cultivation', 'realm', 'health', 'maxHealth', 'wealth', 'safety', 'hp', 'qi', 'spirit', 'skills', 'inventory','invincible'], {}),
    items: worldItems.filter(item => !item.destroyed && (item.quantity ?? 1) > 0 && (item.ownerId === 'player'
      || npcIds.includes(item.ownerId) || (!player.travel && item.ownerId == null && item.locationId === locationId)))
      .sort((a,b) => itemRefScore(b) - itemRefScore(a)).slice(0, 16)
      .map(item => ({...compact(item, ['id', 'name', 'quantity', 'effects', 'description', 'locationId']), ownerId: item.ownerId ?? null,
        ownershipFact:item.ownerId == null ? `${item.name}就在此处，当前无人持有。`
          : `${item.name}现在归${item.ownerId==='player'?player.name:world.characters?.[item.ownerId]?.name||item.ownerId}。`,
        lastTransfer:item.transferHistory?.length?compact(item.transferHistory.at(-1),['from','to','minute','kind','quantity','source']):null})),
    simulationFacts: {
      ...(openLaws.length ? { openLaws, openLawRule: OPEN_LAW_AUTHOR_RULE } : {}),
      relations: list(world.simulation?.relations).filter(row => row.active !== false && [row.fromId, row.toId].some(id => npcIds.includes(id) || id === 'player')).slice(-8),
      beliefs: list(world.simulation?.beliefs).filter(row => npcIds.includes(row.holderId)).slice(-8)
        .map(row => compact(row, ['holderId', 'eventId', 'mode', 'confidence', 'appraisal', 'meaning', 'summary'])),
      commitments: list(world.simulation?.commitments).filter(row => row.state === 'unresolved'
        || row.kind === 'item-transfer' && (npcIds.includes(row.fromId) || row.toId === 'player'))
        .sort((a,b)=>refScore(b,[world.items?.[b.itemId]?.name])-refScore(a,[world.items?.[a.itemId]?.name])
          ||Number(b.state==='pending')-Number(a.state==='pending')||Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,8)
        .map(row=>({...compact(row,['id','kind','state','fromId','toId','itemId','quantity','sourceId','createdAt','expiresAt','description','reason']),
          ...(row.condition?{condition:structuredClone(row.condition)}:{})})),
      rules: list(world.simulation?.rules).slice(-4).map(row => ({ id: row.id, trigger: row.trigger, version: row.version }))
    },
    storyThreads:storyView(world),
    recentExperiences:list(world.simulation?.experiences).filter(e=>e.actorId==='player'||e.targetIds?.includes('player')||e.locationId===locationId).slice(-4).map(e=>compact(e,['id','actorId','targetIds','kind','description','state','minute','locationId','durationMinutes','endsAt'],{description:240})),
    affordances: sceneAffordances(world),
    numericFacts, presentNpcs, departingNpcs, activeQuests, dueEvents, history, memories, rumors,
    terminal: compact(world.terminal, ['ended', 'ending', 'minute', 'type', 'kind', 'state', 'active', 'summary'], { summary: 120 }),
    recentTurns: turns.map(turn => ({ id: text(turn.id, 60), userText: text(turn.userText ?? turn.input, 220),
      blocks: list(turn.blocks).slice(-4).map(block => compact(block, ['type', 'name', 'text'], { text: 240 })) }))
  };
  // Long saves may contain unusually verbose individual facts. Keep the
  // packet capped even when the stored world was produced by an older build.
  const trimOrder = ['history', 'memories', 'rumors', 'recentTurns', 'activeQuests', 'dueEvents', 'nearbyLocations', 'nearbyEdges', 'numericFacts', 'items', 'presentNpcs'];
  while (JSON.stringify(packet).length > 12_000) {
    const field = trimOrder.find(key => packet[key].length > (key === 'presentNpcs' ? 1 : 0));
    if (!field) break;
    if (['activeQuests','items','presentNpcs'].includes(field)) packet[field].pop();
    else packet[field].shift();
  }
  return packet;
}
