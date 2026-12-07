import { ensureSimulation, recordCausalEvent } from './astra-causality.js';
import { resolveAstraPronouns } from './astra-interaction.js';
import { explicitRealityStatement } from './astra-reality-intent.js';
import { seedHash } from './astra-seed.js';

export const OPEN_LAW_AUTHOR_RULE = 'openLaws 是命簿中已生效的虚构法则。按原句时序、对象、条件和范围理解当前场面。明确冲突时以时间较晚的有效敕令为准。knownByIds 只标记亲历者，其他人物只能说自己当场看见的后果，不能凭空知道敕令来源。数值、持有物、死亡、抵达和境界变动以对应实体字段为准。';

const worldScope = /(?:^|[，,；;。:\n]|(?<!不|别|莫)让|使|令|把|将)\s*(?:全世界|整个世界|天下|世间)(?:的|所有|一切|每|都|从|再|不|$)/u;
const withoutQuotes = value => value.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gu, '');

function references(world, statement, focusId) {
  const rows = [world.player, ...Object.values(world.characters), ...Object.values(world.locations),
    ...Object.values(world.factions), ...Object.values(world.items)];
  const targetIds = new Set(rows.filter(entity => entity.id && statement.includes(entity.id)).map(entity => entity.id));
  const names = new Map();
  for (const entity of rows) {
    if (entity.name) names.set(entity.name, [...(names.get(entity.name) || []), entity.id]);
  }
  let unnamed = statement;
  let ambiguous = false;
  for (const [name, ids] of [...names].sort(([a], [b]) => b.length - a.length)) {
    if (!unnamed.includes(name)) continue;
    if (ids.length === 1) targetIds.add(ids[0]);
    else if (!ids.some(id => targetIds.has(id))) ambiguous = true;
    unnamed = unnamed.split(name).join('');
  }
  for (const id of resolveAstraPronouns(world, unnamed, focusId)) targetIds.add(id);
  return { targetIds: [...targetIds], ambiguous };
}

function summarizeDeclaration(declaration) {
  const text = declaration.replace(/\s+/gu, ' ').trim();
  if (text.length <= 140) return text;
  return `${text.slice(0, 96)}…${text.slice(-43)}`;
}

function lawBlocks(law) {
  const body = (explicitRealityStatement(law.declaration) || law.declaration).replace(/^言出法随\s*[:：]?\s*/u,'');
  const result = body.match(/^(?:让|使|令)([^；;。！？!?\r\n]{1,120})[。！!]?$/u)?.[1];
  const mechanical = /财富|气血|修为|境界|复活|杀死|死亡|传送|获得|收入行囊/u;
  const literalResult = result && !mechanical.test(result) && !/如果|除非|然后|并且|以及/u.test(result);
  return [{ type:'narr', text:literalResult ? `敕令落定。${result}。` : `敕令已记入命簿。${summarizeDeclaration(law.declaration)}` }];
}

// This path settles the declared story fact only. Entity mechanics remain the
// responsibility of the caller's independently validated operations.
export function settleOpenRealityLaw(source, { statement, input, turnId, conversationTargetId, knownEffectCount = 0 }) {
  if (typeof statement !== 'string' || !statement.trim() || !turnId) throw new Error('敕令缺少原文或事务编号。');
  const world = structuredClone(source);
  const sim = ensureSimulation(world);
  if (!sim.openLaws || typeof sim.openLaws !== 'object' || Array.isArray(sim.openLaws)) sim.openLaws = {};
  const id = `${String(turnId).slice(0, 60)}:open-law:${seedHash(world.seed, turnId).toString(16)}`;
  if (sim.openLaws[id]) return { world, blocks: lawBlocks(sim.openLaws[id]) };

  const exactChannel = [input?.action, input?.speech].find(text => text && (text === statement || explicitRealityStatement(text) === statement));
  const declaration = exactChannel || (input?.invocation && input.action) || statement;
  const body = statement.replace(/^言出法随\s*[:：]?\s*/u, '');
  const { targetIds, ambiguous } = references(world, body, conversationTargetId || world.flags?.conversation?.npcId);
  const locationId = world.player.travel ? null : world.player.locationId;
  const locations = targetIds.filter(targetId => Object.hasOwn(world.locations, targetId));
  let scope = 'location';
  if (worldScope.test(withoutQuotes(body))) scope = 'world';
  else if (ambiguous || targetIds.some(targetId => targetId !== world.player.id && !locations.includes(targetId))) scope = 'targets';
  else if (!locations.length && !/此地|这里|这地方|当前地点|眼前这处/u.test(body)
    && (targetIds.length || /(?:我|自身|自己|本人|主角)/u.test(body))) scope = 'player';
  const scopeLocationIds = scope === 'location' && !locations.length && locationId ? [locationId] : locations;
  const observableHere = scope === 'world' || scope === 'location' && scopeLocationIds.includes(locationId);
  const witnessIds = locationId ? Object.values(world.characters).filter(npc => npc.alive && !npc.travel
    && npc.locationId === locationId && (observableHere || targetIds.includes(npc.id))).map(npc => npc.id) : [];
  const law = {
    id, state: 'active', kind: 'fictional-law', sourceId: turnId, actorId: world.player.id, declaration,
    minute: world.minute, locationId, scope, targetIds, scopeLocationIds, witnessIds,
    ...(knownEffectCount > 0 ? { mechanicalEffects: knownEffectCount } : {})
  };
  sim.openLaws[id] = law;

  const summary = `敕令已生效：${summarizeDeclaration(declaration)}`;
  const sourceLocationId = locationId || world.player.travel?.from;
  if (sourceLocationId) recordCausalEvent(world, {
    id, actorId: law.actorId, action: 'open_reality_law', targetIds, locationId: sourceLocationId,
    sourceId: turnId, witnessIds, summary, spreadReports: false, impacts: []
  });
  world.history.push({ id, type: 'open_reality_law', minute: law.minute, sourceId: turnId, locationId,
    actors: [law.actorId, ...witnessIds], summary, playerWitnessed: true });
  return { world, blocks: lawBlocks(law) };
}

function queryPhrases(query) {
  const phrases = String(query).match(/[\p{Script=Han}]{2,}|[a-z0-9-]{3,}/giu) || [];
  return new Set(phrases.flatMap(phrase => phrase.length < 4 ? [phrase]
    : Array.from({ length: phrase.length - 2 }, (_, index) => phrase.slice(index, index + 3))));
}

function declarationView(declaration, anchor) {
  if (declaration.length <= 620) return { declaration };
  const start = declaration.slice(0, 180);
  const tail = declaration.slice(-240);
  if (anchor < 160 || anchor >= declaration.length - 230) return { declaration: `${start}…${tail}`, excerpt: true };
  return { declaration: `${start}…${declaration.slice(Math.max(180, anchor - 65), anchor + 125)}…${tail}`, excerpt: true };
}

export function recallOpenRealityLaws(world, query, { locationId, npcIds }) {
  const laws = Object.values(world.simulation?.openLaws || {}).filter(law => law?.state === 'active' && typeof law.declaration === 'string'
    && Array.isArray(law.targetIds) && Array.isArray(law.witnessIds) && Array.isArray(law.scopeLocationIds));
  if (!laws.length) return [];
  const phrases = [...queryPhrases(query)];
  return laws.map((law, index) => {
    const anchor = phrases.map(phrase => law.declaration.indexOf(phrase)).find(position => position >= 0) ?? -1;
    const byId = String(query).includes(law.id);
    const affectedHere = law.targetIds.some(id => npcIds.includes(id));
    const knownByIds = law.witnessIds.filter(id => npcIds.includes(id));
    const applicable = law.scope === 'world' || law.scope === 'player' || law.scope === 'location' && law.scopeLocationIds.includes(locationId);
    const score = Number(byId) * 8 + Number(anchor >= 0) * 4 + Number(affectedHere) * 2 + Number(applicable || knownByIds.length);
    return { law, anchor, score, knownByIds, index, explicitMatch: byId || anchor >= 0 };
  }).filter(match => match.score > 0).sort((a, b) => b.score - a.score || b.index - a.index).slice(0, 3)
    .map(({ law, anchor, knownByIds, explicitMatch }) => ({
      id: law.id, state: law.state, minute: law.minute, scope: law.scope, explicitMatch, targetIds: law.targetIds.slice(0, 12),
      scopeLocationIds: law.scopeLocationIds.slice(0, 6), knownByIds, ...declarationView(law.declaration, anchor),
      ...(law.mechanicalEffects ? { mechanicalEffects: law.mechanicalEffects } : {})
    }));
}
