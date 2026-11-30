import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPausedFor, pauseFor, resumeFor } from './ws-pause.js';

function socket() {
  const s = { paused: false, pause() { s.paused = true; }, resume() { s.paused = false; } };
  return s;
}

test('the socket stays paused until the last reason is dropped', () => {
  const s = socket();
  pauseFor(s, 'resident');
  pauseFor(s, 'ingress');
  assert.equal(s.paused, true);
  resumeFor(s, 'resident');
  assert.equal(s.paused, true, 'the other controller still holds it');
  assert.equal(isPausedFor(s, 'resident'), false);
  assert.equal(isPausedFor(s, 'ingress'), true);
  resumeFor(s, 'ingress');
  assert.equal(s.paused, false);
});

test('a reason is held once however often it is paused', () => {
  const s = socket();
  pauseFor(s, 'resident');
  pauseFor(s, 'resident');
  resumeFor(s, 'resident');
  assert.equal(s.paused, false);
});

test('resuming a reason that is not held does nothing', () => {
  const s = socket();
  pauseFor(s, 'ingress');
  resumeFor(s, 'resident');
  assert.equal(s.paused, true);
  const untouched = socket();
  resumeFor(untouched, 'ingress');
  assert.equal(untouched.paused, false);
});

test('sockets are independent, and one without pause/resume is tolerated', () => {
  const a = socket();
  const b = socket();
  pauseFor(a, 'ingress');
  assert.equal(b.paused, false);
  assert.doesNotThrow(() => { pauseFor({}, 'resident'); resumeFor({}, 'resident'); });
});
