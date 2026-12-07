import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainStoryState } from '../../game/astra-main-story.js';
import { compileAstraContext } from '../../game/astra-context.js';
import { dialogueFrame } from '../../game/astra-dialogue.js';
import { buildAstraLocalMessages } from '../../game/astra-local-prompt.js';
import { preparePlayableNarration, validateAstraNarration } from '../../game/astra-validator.js';
import { fallbackAstraConversation } from '../../game/astra-interaction.js';
import { createAiTurnRunner } from '../../game/ai-turn.js';
import { createTranscriptStore } from '../../game/transcript-store.js';

const setup = () => createMainStoryState('顾长生', () => 'individual-voice');

test('playable narration corrects the protagonist view while leaving literal names and NPC speech intact', () => {
  const world = setup().astraWorld;
  const narration = { type: 'narr', text: '顾长生抬眼，看见林小满正向你走来。她低声唤了一句：“顾长生。”' };
  const dialogue = { type: 'dlg', name: '林小满', text: '顾长生，我问的就是你。' };
  const blocks = [narration, dialogue];
  const strict = validateAstraNarration(world, blocks);
  assert.ok(strict.errors.some(error => error.code === 'third-person-protagonist'));

  const playable = preparePlayableNarration(world, blocks);
  assert.equal(playable.ok, true, JSON.stringify(playable.errors));
  assert.equal(playable.blocks[0].text, '我抬眼，看见林小满正向我走来。她低声唤了一句：“顾长生。”');
  assert.equal(playable.blocks[1], dialogue);
  assert.match(narration.text, /^顾长生/u);
});

test('a perspective correction does not authorize the author to decide or speak for the protagonist', () => {
  const world = setup().astraWorld;
  const result = preparePlayableNarration(world, [
    { type: 'narr', text: '顾长生心想，还是立刻答应为好。' },
    { type: 'narr', text: '顾长生开口说：“我答应了。”' }
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'invented-protagonist-thought'));
  assert.ok(result.errors.some(error => error.code === 'invented-protagonist-speech'));
});

test('engine-owned player rows and literal labels are preserved without author interpretation', () => {
  const world = setup().astraWorld;
  world.locations[world.player.locationId].name = '顾长生祠';
  const player = { type: 'player', text: '你听见了？顾长生已经到了天宫。' };
  const narration = { type: 'narr', text: '顾长生在顾长生祠抬眼看向匾额，上面写着顾长生。' };
  const result = preparePlayableNarration(world, [player, narration]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.blocks[0], player);
  assert.equal(result.blocks[1].text, '我在顾长生祠抬眼看向匾额，上面写着顾长生。');
});

test('private system voice stays in the system block and cannot be overheard by an NPC', () => {
  const world = setup().astraWorld;
  const blocks = [
    { type: 'dlg', name: '林小满', text: '房檐下还有雨声。' },
    { type: 'sys', text: '她这样说，是在等你开口。' },
    { type: 'dlg', name: '林小满', text: '这么沉默，在琢磨什么？' }
  ];
  assert.deepEqual(validateAstraNarration(world, blocks).blocks, blocks);
  const audible = validateAstraNarration(world, [
    { type: 'dlg', name: '林小满', text: '我刚才也听见了你脑海里系统的声音。' },
    { type: 'narr', text: '脑海里的系统开口说道：“先等等。”' }
  ]);
  assert.ok(audible.errors.some(error => error.index === 0 && error.code === 'system-voice-overheard'));
  assert.ok(audible.errors.some(error => error.index === 1 && error.code === 'system-voice-outside-lane'));
});

test('playable narration preserves useful dialogue and prunes unwarranted private predictions', () => {
  const world = setup().astraWorld;
  const reply = { type: 'dlg', name: '赵天霸', text: '顾长生，你手里那封信和这身伤，我都要个说法。' };
  const unwarranted = { type: 'sys', text: '赵天霸是炼气二层，正面冲突你必输。他盯着你的信，那是你唯一的退路。' };
  const grounded = { type: 'sys', text: '正面硬碰有风险。听听他究竟想问什么。' };
  const blocked = validateAstraNarration(world, [reply, unwarranted]);
  assert.ok(blocked.errors.some(error => error.code === 'system-unfounded-forecast'));
  const result = preparePlayableNarration(world, [reply, unwarranted, grounded]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.blocks, [reply, grounded]);
  assert.deepEqual(result.warnings, ['system-unfounded-forecast']);
});

test('quick and local authors retain distinct current stances and relevant personal memories', () => {
  const state = setup();
  const world = state.astraWorld;
  const lin = world.characters['npc:lin-xiaoman'];
  const zhao = world.characters['npc:cast-0'];
  lin.relationships.player = 52;
  zhao.relationships.player = -42;
  lin.memories = [{ id: 'bell', source: 'witness', summary: '林小满曾亲眼看见赤瓷铃被收进木匣。' },
    ...Array.from({ length: 8 }, (_, index) => ({ id: `cloth-${index}`, summary: `这是叠旧布的第${index}件事。` }))];
  const query = '这枚赤瓷铃放在哪？';
  const packet = compileAstraContext(state, query);
  packet.playerTurn = { speech: query, action: '' };
  packet.conversation = { targetId: lin.id, targetName: lin.name };
  const quick = dialogueFrame(packet);
  assert.ok(quick);
  const local = JSON.parse(buildAstraLocalMessages(packet)[1].content.split('\n')[0].replace(/^引擎事实：/u, ''));

  for (const author of [packet, quick, local]) {
    const present = new Map(author.presentNpcs.map(npc => [npc.id, npc]));
    assert.match(present.get(lin.id).voiceCue, /试探|玩笑/u);
    assert.match(present.get(lin.id).voiceCue, /信任/u);
    assert.match(present.get(zhao.id).voiceCue, /体面/u);
    assert.match(present.get(zhao.id).voiceCue, /戒备/u);
    assert.match(present.get(lin.id).memories[0].summary, /赤瓷铃/u);
  }
});

test('open offline replies answer a request to explain according to each real listener’s stance', async () => {
  const speakerIds = ['npc:lin-xiaoman', 'npc:cast-0'];
  const speech = '我想先把来意解释清楚，你愿意听吗？';
  const strict = [];
  const playable = [];
  for (const [index, speakerId] of speakerIds.entries()) {
    const state = setup();
    const world = state.astraWorld;
    const listener = world.characters[speakerId];
    listener.relationships.player = index === 0 ? 52 : -42;
    strict.push(fallbackAstraConversation(world, { targetId: listener.id, speech, facts: [] }).blocks[0].text);
    const runner = createAiTurnRunner({ transcriptStore: createTranscriptStore({ memory: new Map() }), aiClient: {
      narrate: async () => { throw Object.assign(Error('model unavailable'), { status: 503 }); }
    } });
    const result = await runner.runWorld({ state, input: { speech: `${listener.name}，${speech}` },
      settings: { mode: 'groq', openInputOutcomes: true, narrativePolicy: 'playable' } });
    assert.equal(result.ok, true, result.error);
    playable.push(result.blocks.find(block => block.type === 'dlg' && block.name === listener.name)?.text);
    assert.equal(result.state.astraWorld.characters[speakerId].relationships.player, listener.relationships.player);
  }
  assert.equal(strict[0], strict[1]);
  assert.match(playable[0], /愿意听|慢慢说/u);
  assert.match(playable[1], /先说清|作决定/u);
});
