import { explicitRealityStatement } from './astra-reality-intent.js';

export const REALITY_INPUT_LIMIT = 12000;
export const MAX_EXACT_PLAYER_INPUT_CHARS = 48000;
const REALITY_PREFIX = '言出法随：';
const inputChannels = new Set(['speech','action','reality']);
const clean = value => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  .trim();

function normalizeChannel(value, max, explicit = false) {
  const cleaned = clean(value);
  if (explicit || cleaned.length <= max) return cleaned;
  const shortened = cleaned.slice(0, max);
  // Cutting off a closing question can turn a discussion into a real spell.
  return explicitRealityStatement(cleaned) || explicitRealityStatement(shortened) ? cleaned : shortened;
}

export function readExactPlayerTurnInput(input) {
  if (typeof input === 'string') return {speech:'',action:input};
  return { speech:String(input?.speech ?? ''), action:String(input?.action ?? ''),
    ...(input?.invocation === true ? {invocation:true} : {}) };
}

export function validateExactPlayerInput(input) {
  const {speech,action} = readExactPlayerTurnInput(input);
  return speech.length + action.length > MAX_EXACT_PLAYER_INPUT_CHARS
    ? '这段原文超出了单回合存档容量。原文仍在输入框中，可以分几次落笔。' : null;
}

export function playerInputExcerpt(text, limit=600) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  const head = Math.floor((limit-1)/2);
  return value.slice(0,head)+'…'+value.slice(-(limit-head-1));
}

export function normalizePlayerTurnInput(input,{preserveLength=false}={}) {
  if (preserveLength) {
    const original = readExactPlayerTurnInput(input);
    return {...original,speech:clean(original.speech),action:clean(original.action)};
  }
  if (typeof input === 'string') {
    return { speech: '', action: normalizeChannel(input, 1800) };
  }
  const invocation = input?.invocation === true;
  const speech = normalizeChannel(input?.speech, 1200);
  const action = normalizeChannel(input?.action, 1800, invocation);
  return { speech, action, ...(invocation ? { invocation: true } : {}) };
}

export function realityStatementForTurn({ action, speech, invocation }) {
  if (invocation && action) {
    const request = action.replace(/^言出法随\s*[:：]?\s*/u, '');
    return request ? REALITY_PREFIX + request : null;
  }
  return explicitRealityStatement(action) || explicitRealityStatement(speech);
}

export function validateRealityInputLength(statement) {
  const request = String(statement ?? '').replace(/^言出法随\s*[:：]\s*/u, '').trim();
  let length = 0;
  for (const character of request) {
    if (++length > REALITY_INPUT_LIMIT) return `单次敕令最多 ${REALITY_INPUT_LIMIT} 字。请缩短原文后再发动。`;
  }
  return null;
}

export function playerTurnIsEmpty(input) {
  const turn = normalizePlayerTurnInput(input);
  return !turn.speech && !turn.action;
}

export function serializePlayerTurn(input,{exact=false}={}) {
  const turn = exact ? readExactPlayerTurnInput(input) : normalizePlayerTurnInput(input);
  // Persistence/search text only. Semantic ownership lives in the structured
  // speech/action fields; never leak UI labels into model or story text.
  return [turn.speech, turn.action].filter(Boolean).join('\n');
}

export function exactPlayerBlocks(input) {
  const turn = readExactPlayerTurnInput(input);
  const blocks = [];
  if (turn.speech.trim()) blocks.push({type:'player',inputChannel:'speech',text:turn.speech});
  if (turn.action.trim()) {
    const text = turn.invocation && turn.action.startsWith(REALITY_PREFIX)
      ? turn.action.slice(REALITY_PREFIX.length) : turn.action;
    blocks.push({type:'player',inputChannel:turn.invocation?'reality':'action',text});
  }
  return blocks;
}

export function readExactPlayerBlock(block) {
  if (block?.type !== 'player' || !inputChannels.has(block.inputChannel) || typeof block.text !== 'string'
    || !block.text.trim() || block.text.length > MAX_EXACT_PLAYER_INPUT_CHARS) return null;
  return {type:'player',inputChannel:block.inputChannel,text:block.text};
}

export function actionInputForTurn(input) {
  const turn = normalizePlayerTurnInput(input);
  // Speech is a separate, engine-owned channel. Never synthesize a visible
  // "说话：" prefix and feed it back into the action parser/narrator.
  return turn.action || '';
}

export function makeExactSpeechBlock(speech) {
  const exact = normalizePlayerTurnInput({ speech }).speech;
  if (!exact) return null;
  return {
    type: 'narr',
    text: `我说：“${exact}”`,
    engineOwnedPlayerSpeech: true,
    exactPlayerSpeech: exact
  };
}

export function injectExactPlayerSpeech(narration, speech) {
  const block = makeExactSpeechBlock(speech);
  if (!block) return narration;
  const blocks = Array.isArray(narration?.blocks) ? narration.blocks : [];
  return { ...narration, blocks: [block, ...blocks] };
}

export function stripExactPlayerSpeechEcho(blocks, speech, {preserveLength=false}={}) {
  const exact = normalizePlayerTurnInput({ speech },{preserveLength}).speech;
  if (!exact) return blocks;
  return (Array.isArray(blocks) ? blocks : []).map(block => {
    if (block?.type !== 'narr' || block.engineOwnedPlayerSpeech) return block;
    let value = String(block.text || '');
    for (const [left, right] of [['“', '”'], ['「', '」'], ['"', '"']]) {
      const quoted = left + exact + right;
      value = value.split('：' + quoted).join('，').split(':' + quoted).join('，').split(quoted).join('');
    }
    return { ...block, text: value.replace(/([，。！？])\1+/gu, '$1').trim() };
  }).filter(block => block?.type !== 'narr' || block.engineOwnedPlayerSpeech || block.text
    && !/^我(?:低声|轻声|沉声|冷声|高声|大声|开口|直接)?(?:说|道|问|答|喊|喝道|笑道|开口问道)[\s，,。！？：:]*$/u.test(block.text));
}

export function playerTurnDisplay(input) {
  const turn = normalizePlayerTurnInput(input);
  const rows = [];
  if (turn.speech) rows.push({ kind: 'speech', label: '说话', text: turn.speech });
  if (turn.action) rows.push({ kind: 'action', label: '行动', text: turn.action });
  return rows;
}

export function hasInventedPlayerDialogue(blocks) {
  const text = (Array.isArray(blocks) ? blocks : [])
    .filter(block => !block?.engineOwnedPlayerSpeech)
    .map(block => String(block?.text || ''))
    .join('\n');
  // Player speech belongs to the engine. The narrator may describe facial
  // expression or movement, but must not invent first-person quoted dialogue.
  const quoted = /(?:^|[，,。！？；;：:\n])\s*我(?:低声|轻声|沉声|冷声|高声|大声|开口|直接)?(?:说|道|问|答|喊|喝道|笑道)[^。！？\n]{0,24}[“"][^”"\n]+[”"]/u.test(text);
  if (!quoted) return false;
  // Even when speech exists, the model must not repeat/rewrite it; the engine
  // inserts the exact line exactly once.
  return true;
}
