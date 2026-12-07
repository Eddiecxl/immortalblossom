import test from 'node:test';
import assert from 'node:assert/strict';
import * as input from '../../game/player-turn.js';
import { explicitRealityStatement } from '../../game/astra-reality-intent.js';

test('explicit law input keeps the end beyond the ordinary textarea limits', () => {
  const action = '言出法随：' + '先保持此处草木原状。'.repeat(220) + '\n最后令我的气血恢复。';

  assert.equal(input.normalizePlayerTurnInput({ action, invocation: true }).action, action);
  assert.equal(input.normalizePlayerTurnInput({ action }).action, action);
  assert.equal(input.normalizePlayerTurnInput({ speech: action }).speech, action);
  assert.equal(input.serializePlayerTurn(action), action);
});

test('a question ending after the ordinary input limit cannot become a law by truncation', () => {
  const speech = '言出法随：' + '让草木保持原状，'.repeat(240) + '这样可以吗？';

  assert.equal(explicitRealityStatement(input.normalizePlayerTurnInput({ speech }).speech), null);
});

test('the law length limit counts Unicode code points and leaves a long draft intact', () => {
  const request = '𠀀'.repeat(11999) + '止';
  const action = '言出法随：' + request;
  const oversized = action + '。';

  assert.equal(input.validateRealityInputLength(action), null);
  assert.match(input.validateRealityInputLength(oversized), /12,?000/u);
  assert.equal(input.normalizePlayerTurnInput({ action: oversized, invocation: true }).action, oversized);
});
