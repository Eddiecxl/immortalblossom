// A conservative guard for model prose. Rejected blocks never become Engine mutations.
import { validateConditionReferences, evaluateCondition } from './astra-expression.js';
import {hasInternalMetric,repeatsOpening} from './astra-narrative-style.js';
const list = value => Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [];
const idOf = value => typeof value === 'string' ? value : value?.id ?? '';
const placeOf = value => value?.locationId ?? value?.location ?? value?.at ?? '';
const stateOf = value => String(value?.status ?? value?.lifeState ?? value?.state ?? '').toLowerCase();
const dead = value => value?.alive === false || ['dead', 'deceased', 'erased'].includes(stateOf(value));
const destroyed = value => value?.destroyed === true || ['destroyed', 'erased'].includes(stateOf(value));
const provenance = value => Boolean(value?.provenance || value?.origin || value?.source || list(value?.creationHistory).length);
const normalized = value => String(value ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
const names = value => [value?.name, value?.title, value?.id].filter(Boolean).map(String);
const mentions = (text, value) => names(value).some(name => name.length > 1 && text.includes(name));
const hasClaim = (block, type) => list(block?.claims).filter(claim => claim?.type === type);
const QUOTED = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"/gu;
const outsideQuotes = text => text.replace(QUOTED, '');
const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function narratorReferences(world) {
  const playerName = typeof world.player?.name === 'string' ? world.player.name : '';
  const otherNames = new Set(['characters', 'items', 'locations', 'factions'].flatMap(field => list(world[field])
    .map(entity => entity?.name).filter(name => typeof name === 'string' && name)));
  const labels = new Set(['玩家', '主角', '主人公']);
  if ([...playerName].length >= 2 && !otherNames.has(playerName)) labels.add(playerName);
  const protectedNames = [...otherNames].filter(name => [...labels].some(label => name.includes(label)));
  const pattern = new RegExp([...protectedNames, ...labels, '你们', '你', '您']
    .sort((a, b) => b.length - a.length).map(escapePattern).join('|'), 'gu');
  return prose => {
    let thirdPerson = false;
    let secondPerson = false;
    const rewrite = text => text.replace(pattern, (label, offset) => {
      if (otherNames.has(label)) return label;
      const lead = text.slice(Math.max(0, offset - 14), offset);
      if (labels.has(label)) {
        if (/(?:名字|姓名|署名|落款|我叫|姓|叫做|名叫|名为|称作|写着|写有)(?:为|是)?[：:\s]*$/u.test(lead)) return label;
        thirdPerson = true;
        return '我';
      }
      secondPerson = true;
      if (label === '你们' || /(?:[说问答喊]|[说问答喊]道|提醒|吩咐)[：:，,]\s*$/u.test(lead)) return label;
      return '我';
    });
    let result = '', cursor = 0;
    for (const match of prose.matchAll(QUOTED)) {
      result += rewrite(prose.slice(cursor, match.index)) + match[0];
      cursor = match.index + match[0].length;
    }
    return { text: result + rewrite(prose.slice(cursor)), thirdPerson, secondPerson };
  };
}

function hasUnsupportedSystemForecast(prose, packet) {
  const sentences = outsideQuotes(prose).split(/[。！；\n]/u).filter(sentence => !/[？?]|未必|不一定|并非|不是说/u.test(sentence));
  const soleRoad = packet.affordances?.roads?.length === 1 ? packet.affordances.roads[0].name : '';
  return sentences.some(sentence => /(?:你|宿主)(?:必[输败死]|(?:必定|一定|注定)(?:会)?(?:输|败|死|失败))/u.test(sentence)
    || /唯一(?:的)?(?:退路|生路|活路|出路)/u.test(sentence) && !(soleRoad && sentence.includes(soleRoad)));
}

function currentActorAssertions(text,actor){
 return text.split(/[。！？!?；;]|[，,](?=但|可是|然而|此刻|这时|现在)/u).filter(part=>mentions(part,actor)
  &&(!/生前|曾经|当年|回忆|记得|想起|说过|梦见|梦中|假如|如果|要是/u.test(part)
   ||/(?:此刻|这时|现在|眼下).{0,16}(?:说|开口|喊|复活|重生)/u.test(part)));
}
function attributesSpeechTo(text,actor,characters){
 for(const label of names(actor)){
  const at=text.indexOf(label);if(at<0)continue;
  if(/看着|望着|提到|谈及|说起|关于|指着|对着/u.test(text.slice(Math.max(0,at-4),at)))continue;
  const tail=text.slice(at+label.length),verb=tail.match(/说|问道|答道|开口|交谈|喊道|speaks?|says?/iu);
  if(!verb||verb.index>24)continue;
  const lead=tail.slice(0,verb.index);
  if(characters.some(other=>other!==actor&&mentions(lead,other))||/[，,]\s*我/u.test(lead))continue;
  return true;
 }
 return false;
}
export function preparePlayableNarration(world,blocks,packet={}){
 const rewrite=narratorReferences(world?.astraWorld??world??{});
 let corrected=false;
 const adjusted=(Array.isArray(blocks)?blocks:[]).map(block=>{
  if(block?.type!=='narr'||block.engineOwnedPlayerSpeech||typeof block.text!=='string')return block;
  const {text}=rewrite(block.text);
  if(text===block.text)return block;
  corrected=true;
  return {...block,text};
 });
 const first=validateAstraNarration(world,adjusted,packet);
 const removable=new Set(['repeated-opening','repetition','unfinished-player-line','empty-handoff','internal-metric']);
 const bad=new Set(first.errors.filter(e=>removable.has(e.code)||e.code==='system-unfounded-forecast'
  && first.errors.every(other=>other.index!==e.index||other.code===e.code||removable.has(other.code))).map(e=>e.index));
 const kept=adjusted.filter((_,index)=>!bad.has(index));
 if(!kept.length)return {...first,warnings:[]};
 const checked=validateAstraNarration(world,kept,packet);
 return {...checked,blocks:kept,warnings:[...(corrected?['protagonist-perspective']:[]),...first.errors.filter(e=>bad.has(e.index)).map(e=>e.code)]};
}

function speakerOf(block, characters) {
  const key = block?.actorId ?? block?.speakerId ?? block?.name ?? block?.speaker;
  return characters.find(actor => key && (idOf(actor) === key || actor.name === key));
}

function terminalExtinction(terminal) {
  if (!terminal) return false;
  const kind = String(terminal?.ending ?? terminal?.type ?? terminal?.kind ?? terminal?.state ?? terminal).toLowerCase();
  return terminal?.active !== false && terminal?.ended !== false
    && /all.life|extinct|erased.world|world.destroy|灭世|万物消亡|众生俱灭/u.test(kind);
}

/**
 * Validate proposed blocks against Engine state. Returns {ok, errors, blocks}.
 * Each error is {index, code, message}; blocks contains only original accepted
 * blocks. Callers should repair/retry when ok is false, not commit partial prose.
 */
export function validateAstraNarration(world, blocks, packet = {}) {
  const source = world?.astraWorld ?? world ?? {};
  const candidates = Array.isArray(blocks) ? blocks : [];
  const characters = list(source.characters ?? source.npcs);
  const locations = list(source.locations);
  const quests = list(source.quests);
  const items = list(source.items);
  const secrets = list(source.secrets);
  const currentPlace = placeOf(source.player) || packet?.location?.id || source.currentLocationId;
  const currentLocation = locations.find(loc => idOf(loc) === currentPlace || loc?.name === currentPlace);
  const currentId = idOf(currentLocation) || currentPlace;
  const minute = Number(source.minute ?? packet?.minute ?? 0);
  const dueEvents = list(source.eventQueue).filter(event => Number(event?.dueAt ?? event?.minute) <= minute);
  const recentText = list(packet?.recentTurns).flatMap(turn => list(turn?.blocks).map(block => normalized(block?.text))).filter(x => x.length >= 12);
  const errors = [];
  const accepted = [];
  const narrator = narratorReferences(source);
  const firstNarr=candidates.find(b=>b?.type==='narr'&&!b.engineOwnedPlayerSpeech);
  const lastSceneBlock=candidates.filter(b=>b?.type==='dlg'||b?.type==='narr'&&!b.engineOwnedPlayerSpeech).at(-1);

  for (const [index, block] of candidates.entries()) {
    const start = errors.length;
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') {
      errors.push({ index, code: 'invalid-block', message: 'Narration block is malformed.' });
      continue;
    }
    if (block.type === 'player' || block.type === 'narr' && block.engineOwnedPlayerSpeech) {
      accepted.push(block);
      continue;
    }
    const prose = block.text;
    const speaker = block.type === 'dlg' ? speakerOf(block, characters) : null;
    const reject = (code, message) => errors.push({ index, code, message });
    if (packet.turnHandoff && block===lastSceneBlock
      && /^(?:(?:那|那么|所以|好了)[，,。]?\s*)?(?:你(?:接下来|现在|还)?(?:想|要|打算)(?:做什么|怎么办|聊什么)|接下来该怎么办|世界(?:依旧|仍然|仍)?按(?:着)?自己的(?:节奏|时辰)运转)[。！？!?\s]*$/u.test(prose))
      reject('empty-handoff','结尾缺少当前具体可回应的局面。用本轮人物的问题、尚待答复的提议或眼前待处理的事交回主角，不用泛泛的你想做什么。');
    if (block.type==='dlg' && packet.conversation?.firstContact && speaker?.id===packet.conversation.targetId
      && /(?:昨[天晚日儿]|前天|上次|以前|从前).{0,32}(?:你家|你(?:还|曾|答应|说过|给过|喊|连|就)|我们|咱们)|(?:住你隔壁|老邻居|老相识)/u.test(prose))
      reject('invented-shared-past','这是刚刚发生的首次交谈，没有这些共同旧事。按真实身份直接回应，不编昨天的拜访、邻居关系或旧承诺。');
    if (packet.planMode === 'reality' && /言出法随|言灵/u.test(prose)) {
      const realmGate = /(?:凡人|凡俗|尚未修炼|未修炼).{0,24}(?:不能|无法|不可|用不了|施展不了)|(?:境界|修为|灵力).{0,16}(?:不足|不够|太低|低微).{0,16}(?:不能|无法|失败|用不了)|(?:不能|无法|不可|用不了|施展不了)(?!因|由于).{0,30}(?:凡人|凡俗|境界|修为|灵力)|(?:必须|需要|须|只有|等到).{0,24}(?:境界|修为|修炼|灵力).{0,24}(?:才能|才可|方能|方可)/u;
      if (realmGate.test(prose)) reject('reality-realm-gate', '言出法随在凡人及任何境界都100%成功，不能以修为或境界拒绝明确改写。');
      const applied = packet.realityApplied === true || packet.settledAction === 'reality'
        && list(source.history).some(event => event.type === 'reality_mutation' && event.applied && event.minute >= minute - 1);
      if (applied && /(?:言出法随|言灵).{0,16}(?:失败|失效|未生效|没有生效|未能生效|尚未生效|无法生效|无效)|(?:世界|现实).{0,12}(?:没有|并未|未)(?:发生)?(?:改变|变化|改写)/u.test(prose))
        reject('settled-reality-denied', '已由Engine落账的言出法随不能被叙事描述为失败或未改变现实。');
    }
    if (block.type === 'narr') {
      const perspective = narrator(prose);
      if (perspective.secondPerson)
        reject('second-person-protagonist', '旁白由主角用“我”叙述。保留人物的原话，修正引号外对主角的第二人称。');
      if (perspective.thirdPerson)
        reject('third-person-protagonist', '旁白用主角第一人称“我”，不要用主角姓名或“玩家”作第三人称叙事。');
      if (/(?:^|[。！？；，：\s])我(?:在心里|心中|心里)?(?:心想|暗想|暗自决定|心说|想道)/u.test(outsideQuotes(perspective.text)))
        reject('invented-protagonist-thought', '不要替主角作决定或写他未表达的心思，只写我可感知的当下。');
      if (/(?:^|[。！？；，：\s])我(?:低声|轻声|开口|沉声|直接)?(?:说|道|问|答|喊)(?:道)?\s*[，,：:]?\s*[“「『"]/u.test(perspective.text))
        reject('invented-protagonist-speech', '主角原话由引擎逐字显示，作者不能代主角发言。');
      if (/系统(?:[^。！？；“「『"]{0,14})(?:开口|说|提醒|插话|声音响起)(?:道)?\s*[：:]\s*[“「『"]/u.test(prose))
        reject('system-voice-outside-lane', '系统只在 sys 块私下对主角说话，按实际发生顺序放入该块。');
    }
    if (block.type === 'dlg' && /(?:我|我们|大家)(?:刚才|方才|也|都|竟|确实){0,3}听[见到](?:了)?[^。！？；]{0,18}(?:脑海|脑中|心里|意识里)[^。！？；]{0,12}系统/u.test(prose))
      reject('system-voice-overheard', '只有主角听得到脑内系统，人物按自己可听可见的内容接话。');
    if (block.type === 'sys' && hasUnsupportedSystemForecast(prose, packet))
      reject('system-unfounded-forecast', '系统预警应基于当前危险。不要把未发生的胜负或逃生选择写成定局。');
    const playerSpeech = normalized(packet?.playerTurn?.speech);
    if (block.type === 'narr' && playerSpeech.length >= 4 && normalized(prose).includes(playerSpeech))
      reject('player-speech-echo', 'Narration repeats the player line already displayed by the Engine.');
    if (block.type === 'narr' && /(?:我说|我问|我开口问道)[，,]\s*(?:$|[。！？])/u.test(prose))
      reject('unfinished-player-line', 'Narration leaves an empty player speech line.');
    if (block.type === 'narr' && list(packet?.presentNpcs).length
      && /(?:身边空无一人|近旁空无一人|此刻我身边空无一人|眼前确实空荡荡的)/u.test(prose))
      reject('present-npc-denied', 'Narration denies people who are present in Engine state.');

    if (block.type === 'dlg') {
      if (terminalExtinction(source.terminal))
        reject('terminal-ordinary-life', 'Ordinary character dialogue contradicts terminal extinction.');
      if (!speaker) reject('unknown-speaker', 'Speaker is not an Engine character.');
      else if (dead(speaker))
        reject('dead-speaker', 'Dead character cannot speak normally.');
      else if (source.player?.travel)
        reject('absent-speaker', 'The player is on the road; origin and destination residents are not present.');
      else if ((placeOf(speaker) !== currentId && placeOf(speaker) !== currentLocation?.name || speaker.travel)
        && !(packet?.conversation?.targetId === speaker.id && packet.conversation.presentAtStart
          && speaker.travel?.from === currentId))
        reject('absent-speaker', 'Speaker is not present at the player location.');
      if (speaker) {
        const knownFacts = [...list(speaker.knownFactIds), ...list(speaker.knowledge)].map(idOf);
        for (const factId of list(block.factIds).map(idOf)) {
          if (!knownFacts.includes(factId)) reject('unknown-fact', 'Speaker cites a fact absent from their Engine knowledge.');
        }
      }
    }
    for (const actor of characters) {
      const assertions=currentActorAssertions(prose,actor);
      if (dead(actor) && assertions.some(part=>attributesSpeechTo(part,actor,characters))) {
        reject('dead-speaker', 'Prose gives ordinary speech to a dead character.');
        break;
      }
      if (dead(actor) && assertions.some(part=>/又活|仍活|还活|活着|复活|重生|死而复生|alive again|resurrect/iu.test(part))
        && !/传闻|梦里|尚未|(?:希望|盼望|想要|打算|尝试|试着).{0,24}(?:复活|重生)/u.test(prose)) {
        reject('unrecorded-resurrection', 'A dead character cannot return through prose without an Engine resurrection.');
        break;
      }
    }
    const claimedPlace = block.locationId ?? block.location;
    if (claimedPlace && claimedPlace !== currentId && claimedPlace !== currentLocation?.name)
      reject('impossible-location', 'Narration moved to a location without an Engine transition.');
    if (Number.isFinite(Number(block.minute)) && Number(block.minute) < minute)
      reject('time-reversal', 'Narration time precedes Engine time.');
    for (const loc of locations) {
      if (destroyed(loc) && mentions(prose, loc)
        && /完好|无损|依旧|如初| intact|standing|untouched|繁华/u.test(prose)) {
        reject('destroyed-location', 'Destroyed location is described as intact.');
        break;
      }
    }
    for (const claim of hasClaim(block, 'item')) {
      const item = items.find(x => idOf(x) === claim.id || x?.name === claim.id);
      if (!item || !provenance(item)
        || (item.ownerId && !['player', source.player?.id].includes(item.ownerId)))
        reject('unsupported-item', 'Item claim lacks an Engine instance and provenance.');
    }
    for (const claim of hasClaim(block, 'state')) {
      try {
        const condition={op:'eq',left:{entityId:claim.entityId,field:claim.field},right:claim.value};
        validateConditionReferences(source,condition);
        if (!evaluateCondition(source,condition)) throw new Error('state mismatch');
      } catch {
        reject('unsupported-state', `事实声明与命簿不符：${claim.entityId}.${claim.field}，不能把玩家的说法当作已发生的改变。`);
      }
    }
    if (speaker&&!/考虑|可能|或许|尚未答应|不能|不愿|不会|不可以|[?？]/u.test(prose)
      &&/我(?:现在|愿意|可以|会|将|答应|准备|愿|自当|定会){1,3}[^。！？]{0,12}(?:归还|还给|给你(?!解释|说明|讲述|讲讲|讲清|回答|解答)|送你|赠你|交付|交给|借你)/u.test(prose)) {
      const reference=prose+' '+String(packet.playerTurn?.speech||'');
      const held=items.filter(item=>!item.destroyed&&item.ownerId===speaker.id
        &&String(item.name||'').split('·')[0].length>=2&&reference.includes(item.name.split('·')[0]));
      if (held.length===1&&!list(source.simulation?.commitments).some(offer=>offer.kind==='item-transfer'
        &&offer.state==='pending'&&offer.fromId===speaker.id&&offer.itemId===held[0].id))
        reject('unrecorded-promise',`人物已明确提出交付${held[0].name}，必须用commitment.offer落账（fromId:${speaker.id},toId:player,itemId:${held[0].id}）；不能只在对白许诺或自动接受。尚未决定则明确说明。`);
    }
    // A small prose safety net complements explicit state claims. It applies to
    // every real item, including seed and player-created instances, never to a
    // named opening scene. Questions/offers are not completed acquisition.
    if (block.type === 'dlg' || block.type === 'narr') {
      // Existing possessions cannot move to a different hand as decoration.
      // Require an explicit subject (or the sole named subject of a sentence),
      // so mere mentions, questions and offers don't invent a transfer either.
      if(block.type==='narr')for(const sentence of prose.split(/[。！？!?]/u)){
        if(/没有|并未|还没|未曾|假如|如果|试图/u.test(sentence))continue;
        const holding=sentence.match(/拿着|捏着|握着|抱着|攥着|手持/u);if(!holding)continue;
        const subjects=characters.filter(n=>n.name&&sentence.slice(0,holding.index).includes(n.name));
        if(subjects.length!==1)continue;
        const actor=subjects[0],suffix=sentence.slice(holding.index);
        const aliases=[...new Set(items.map(i=>String(i.name||'').split('·')[0]).filter(n=>n.length>=2&&suffix.includes(n)))];
        for(const alias of aliases)if(!items.some(i=>String(i.name||'').split('·')[0]===alias&&!i.destroyed&&i.ownerId===actor.id))
          reject('unsupported-item',`${actor.name}并未持有${alias}，不能把其他人的物品写在此人手里。`);
      }
      for (const clause of prose.match(/[^。！？!?；]+[。！？!?；]?/gu)||[]) {
        if (/[?？]|吗|未|没有|还没|并未|如果|假如|是否|愿意|曾经|从前|过去/u.test(clause)) continue;
        const received=clause.match(/(?:你|我|玩家|主角)(?:(?:(?:刚刚|刚才|已经|早已|才|刚|已|又|终于|确实|先前)){1,5}(?:收下|拿到|得到|获得|接过|领到)|(?:收下|拿到|得到|获得|接过|领到)(?:了|我赠予的|我给的|我的|这|那))/u);
        if (!received) continue;
        const suffix=clause.slice(received.index+received[0].length);
        const itemAliases=[...new Set(items.map(item=>String(item.name||'').split('·')[0]))];
        let aliases=itemAliases.filter(alias=>alias.length>=2&&suffix.includes(alias));
        if (!aliases.length) {
          const referenced=String(packet.playerTurn?.speech||'')+' '+String(packet.playerTurn?.action||'');
          const candidates=itemAliases.filter(alias=>alias.length>=2&&(prose.includes(alias)||referenced.includes(alias)));
          // Resolve a single discourse referent; multiple items need explicit
          // state claims rather than guessing who received every mentioned item.
          if (candidates.length===1) aliases=candidates;
        }
        for (const alias of aliases) {
          const receiver=block.type==='dlg'&&received[0].startsWith('我')?speaker?.id:(source.player?.id||'player');
          const matches=items.filter(item=>String(item.name||'').split('·')[0]===alias);
          if (!matches.some(item=>!item.destroyed&&item.ownerId===receiver))
            reject('unsupported-item', `${alias}没有归${receiver==='player'?'玩家':speaker?.name}；没有结算交付，不能声称已经收下。`);
        }
      }
    }
    for (const claim of hasClaim(block, 'skill')) {
      const skills = list(source.player?.skills).map(x => idOf(x) || String(x));
      if (!skills.includes(claim.id)) reject('unsupported-skill', 'Skill claim is absent from Engine player state.');
    }
    if (/凭空|突然变出/u.test(prose) && /物|剑|丹|玉|宝|灵石/u.test(prose))
      reject('unsupported-item', 'Prose creates an item without an Engine event.');
    if (block.type==='narr'&&!/未|没有|还没|并未|如果|假如|试图/u.test(prose)) {
      const addressed=characters.filter(n=>n.name&&String(packet.playerTurn?.action||'').includes(n.name));
      const mentioned=characters.filter(n=>n.name&&prose.includes(n.name));
      const recipient=addressed.length===1?addressed[0]:mentioned.length===1?mentioned[0]:null;
      if (recipient&&(/(?:她|他)(?:接过|收下|拿到)/u.test(prose)
        ||['接过','收下','拿到'].some(verb=>prose.includes(recipient.name+verb)))) {
        const parts=prose.split(/[，。；]/u),receiptParts=[];
        for (let at=0;at<parts.length;at++) if (/(?:她|他)(?:接过|收下|拿到)/u.test(parts[at])
          ||['接过','收下','拿到'].some(verb=>parts[at].includes(recipient.name+verb))) {
          receiptParts.push(parts[at]);
          if (at>0&&/交给|递给|送给|赠给/u.test(parts[at-1])) receiptParts.push(parts[at-1]);
        }
        const receiptText=receiptParts.join('，');
        const aliases=[...new Set(items.map(item=>String(item.name||'').split('·')[0]))].filter(alias=>alias.length>=2&&receiptText.includes(alias));
        for (const alias of aliases) if (!items.some(item=>String(item.name||'').split('·')[0]===alias&&!item.destroyed&&item.ownerId===recipient.id))
          reject('unsupported-item',`${recipient.name}尚未真实持有${alias}；若确实收下，必须通过resource.transfer结算，不能只修改旁白。`);
      }
    }
    const acquired = block.type === 'narr' && prose.match(/(?:我|玩家|主角)(?:得到|获得|拾得|捡到|领到|拿到|接过|收下)(?:了|一件|一把|一枚|一颗|一块)?([^，。！？；\s]{2,20})/u)?.[1];
    if (acquired) {
      const item = items.find(x => (x?.name && acquired.includes(x.name)) || idOf(x) === acquired);
      if (item && (item.destroyed || !provenance(item) || item.ownerId !== (source.player?.id || 'player'))
        || !item && /剑|丹|玉|石|宝|符|药|珠|甲|刀|戒|玺/u.test(acquired))
        reject('unsupported-item', 'Prose awards an item without valid Engine ownership and provenance.');
    }
    const learned = prose.match(/(?:我|玩家|主角)?(?:学会|掌握|领悟)(?:了)?([^，。！？；\s]{2,20})/u)?.[1];
    if (learned && /术|功|诀|法|剑意|技能/u.test(learned)) {
      const skills = list(source.player?.skills);
      if (!skills.some(skill => (typeof skill === 'string' && learned.includes(skill)) || (skill?.name && learned.includes(skill.name)) || idOf(skill) === learned))
        reject('unsupported-skill', 'Prose awards a skill absent from Engine player state.');
    }
    for (const secret of secrets) {
      const secretText = String(secret?.text ?? secret?.summary ?? '');
      if (secretText.length < 4 || !prose.includes(secretText)) continue;
      const allowed = list(secret.knownBy ?? secret.knownByIds ?? secret.knownByActorIds).map(idOf);
      if (!speaker || !allowed.includes(idOf(speaker)) && !allowed.includes(speaker.name))
        reject('forbidden-secret', 'Speaker does not know this secret.');
    }
    for (const quest of quests) {
      if (['completed', 'failed', 'expired', 'resolved', 'abandoned'].includes(stateOf(quest))
        && mentions(prose, quest) && /重新开始|重启|再次接取|从头|restart|begins? again/iu.test(prose)) {
        reject('finished-quest', 'A finished quest cannot restart through narration.');
        break;
      }
    }
    if (terminalExtinction(source.terminal) && /人声鼎沸|商贩|百姓|村民|照常|日常生活|热闹|crowd|marketplace|ordinary life/iu.test(prose))
      reject('terminal-ordinary-life', 'Ordinary life contradicts terminal extinction.');
    if (dueEvents.length && /仍在赶来|还在路上|尚未抵达|还有[一二三四五六七八九十\d]+分钟|still approaching|minutes away/iu.test(prose)) {
      const arrival = dueEvents.find(event => /arriv|抵达|到达/iu.test(String(event.type ?? '')));
      const actor = characters.find(x => idOf(x) === (arrival?.payload?.actorId ?? arrival?.actorId));
      if (arrival && (!actor || mentions(prose, actor))) reject('stale-eta', 'Due arrival is still described as pending.');
    }
    if(block.type==='narr'&&!source.player?.travel&&characters.some(n=>!dead(n)&&!n.travel&&placeOf(n)===currentId)
      &&/(?:周围|身边|眼前)(?:确实|已|竟|却)?(?:空无一人|没有(?:任何人|一个人|别人)|一个人也没有)/u.test(prose))
      reject('presence-contradiction','真实存活人物仍在场，不能将周围写成无人；根据当前人物位置续写。');
    if(hasInternalMetric(prose))reject('internal-metric','不要朗读内部数值、评分、代价或操作代码；依据相同事实写成自然伤势、险情或人物态度。');
    if(block===firstNarr&&packet.narrativeContinuity?.sameScene&&repeatsOpening(prose,packet.narrativeContinuity.recentOpenings))
      reject('repeated-opening','场景正在延续，开头再次铺陈了近期同样的环境。直接承接人物这次的新反应，不重写布景。');
    const line = normalized(prose);
    if (line.length >= 12 && recentText.some(previous => previous === line || previous.includes(line) || line.includes(previous) && previous.length >= 12))
      reject('repetition', 'Narration repeats a substantial recent passage.');
    if (errors.length === start) accepted.push(block);
  }
  return { ok: errors.length === 0, errors, blocks: accepted };
}
