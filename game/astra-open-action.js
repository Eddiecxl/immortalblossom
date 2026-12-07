import { assessIntent, ensureSimulation, recordCausalEvent } from './astra-causality.js';
import { fallbackAstraConversation } from './astra-interaction.js';
import { compileLocalInteraction } from './astra-local-interaction.js';
import { playerInputExcerpt } from './player-turn.js';

export function settleOpenAction(world, origin, { input, action, conversation, turnId }) {
  const targetId = conversation?.targetId || null;
  const intents = ensureSimulation(world).intents;
  const intent = intents[turnId] || { ...assessIntent(origin, input, targetId), id:turnId, minute:origin.minute };
  const witnessIds = Object.values(origin.characters).filter(npc => npc.alive && !npc.travel
    && !origin.player.travel && npc.locationId === origin.player.locationId).map(npc => npc.id);
  const blocks = [];
  if (input.action && intent.modality === 'action') {
    const evidence = input.action;
    const local = !action.attempt && compileLocalInteraction(origin, evidence);
    const gestures = local?.operations?.every(operation => operation.kind === 'gesture' && !operation.durationMinutes)
      ? local.operations : [];
    const preview = [...evidence].slice(0, 96).join('');
    const quote = preview === evidence ? preview : preview + '…';
    const outcome = gestures.length ? 'performed' : action.attempt ? 'blocked' : 'attempted';
    let summary;
    if (gestures.length) {
      const description = gestures.map(operation =>
        '我' + operation.description.slice(origin.player.name.length)).join('');
      summary = description;
    } else if (action.attempt) {
      const reason = String(action.attempt.reason).replace(/[。！!]+$/u, '');
      summary = `我试着这样做：「${quote}」。${reason}。`;
    } else {
      const place = origin.player.travel ? '脚下这段路' : origin.locations[origin.player.locationId]?.name || '眼前这处';
      summary = `我在${place}试着这样做：「${quote}」。动作已经起了头，想要的结果暂时还没出现。`;
    }
    intents[turnId] = { ...intent, evidence:playerInputExcerpt(evidence), evidenceSourceId:turnId, outcome };
    const targets = gestures.length ? gestures.flatMap(operation => operation.targetIds)
      : intent.targetId ? [intent.targetId] : [];
    recordCausalEvent(world, { id:`${turnId}:ordinary-action`, sourceId:turnId, actorId:origin.player.id,
      action:gestures.length ? 'player_gesture' : 'player_action_attempt',
      targetIds:targets, witnessIds, locationId:origin.player.locationId, summary });
    blocks.push({ type:'narr', text:summary });
  }
  if (input.speech) {
    const reply = fallbackAstraConversation(world, conversation, { personalized: true });
    if (reply) blocks.push(...reply.blocks);
    else if (witnessIds.length) blocks.push({ type:'narr', text:'话已经说出口。近旁的人听见了，眼下还没有接话。' });
    else blocks.push({ type:'narr', text:'话音落下，四下没有人在近旁听见。' });
  }
  if (!blocks.length) blocks.push({ type:'narr', text:input.action
    ? '我把这件事在心里过了一遍，眼前还没有人因此动身。'
    : '这片刻过去，眼下的场面依旧在继续。' });
  return blocks;
}
