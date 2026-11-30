import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ResidentArtifactBudget, residentBudgetConfigFromEnv, type IntakeControl } from './artifact-resident-budget.js';

function recordingIntake(): IntakeControl & { paused: number; resumed: number } {
  const state = {
    paused: 0,
    resumed: 0,
    pause() { state.paused++; },
    resume() { state.resumed++; },
  };
  return state;
}

const config = (over: Partial<ReturnType<typeof residentBudgetConfigFromEnv>> = {}) => ({
  processCapBytes: 1000,
  perAgentCapBytes: 400,
  resumeFraction: 0.5,
  pauseDeadlineMs: 0, // deadline off unless a test sets it
  ...over,
});

test('per-agent cap pauses only the flooding connection', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const b = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  budget.registerTask({ agentId: 'b', taskId: 't2', intake: b, onShed: () => {} });

  ta.charge(300);
  assert.equal(a.paused, 0, 'under the per-agent cap: not paused');
  ta.charge(200); // a now at 500 > 400 per-agent cap
  assert.equal(a.paused, 1, 'crossing the per-agent cap pauses agent a');
  assert.equal(b.paused, 0, 'agent b is untouched (fairness)');
  assert.ok(budget.isPaused('a') && !budget.isPaused('b'));
});

test('process-wide saturation pauses every connection', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const b = recordingIntake();
  const idle = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  const tb = budget.registerTask({ agentId: 'b', taskId: 't2', intake: b, onShed: () => {} });
  budget.registerTask({ agentId: 'idle', taskId: 't3', intake: idle, onShed: () => {} });

  ta.charge(390); // under the 400 per-agent cap
  tb.charge(390);
  assert.equal(a.paused + b.paused + idle.paused, 0);
  const last = tb.charge(300); // b over its own cap; total 1080 >= 1000
  assert.equal(b.paused, 1);
  assert.equal(a.paused, 1, 'intake stops everywhere once the process is saturated');
  assert.equal(idle.paused, 1, 'including a connection that holds nothing yet');
  last();
  assert.equal(idle.resumed, 0, 'total 780 is still above the low-water mark');
});

test('a tenant paused for another tenant\'s burst is resumed at the deadline without losing a task', async () => {
  const budget = new ResidentArtifactBudget(config({ perAgentCapBytes: 2000, pauseDeadlineMs: 20 }));
  const flooder = recordingIntake();
  const quiet = recordingIntake();
  const idle = recordingIntake();
  const shed: string[] = [];
  const tf = budget.registerTask({ agentId: 'flooder', taskId: 'f', intake: flooder, onShed: () => shed.push('f') });
  const tq = budget.registerTask({ agentId: 'quiet', taskId: 'q', intake: quiet, onShed: () => shed.push('q') });
  budget.registerTask({ agentId: 'idle', taskId: 'i', intake: idle, onShed: () => shed.push('i') });

  tq.charge(50);
  tf.charge(1200); // total 1250 >= 1000; fair share 625
  assert.equal(flooder.paused, 1);
  assert.equal(quiet.paused, 1);
  assert.equal(idle.paused, 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(shed, ['f'], 'only the connection holding a fair share sheds');
  assert.equal(quiet.resumed, 1, 'the others are resumed, with their tasks intact');
  assert.equal(idle.resumed, 1);
});

test('a connection over its own cap sheds even when the process is not saturated', async () => {
  const budget = new ResidentArtifactBudget(config({ pauseDeadlineMs: 20 }));
  const a = recordingIntake();
  const shed: string[] = [];
  const ta = budget.registerTask({ agentId: 'a', taskId: 't', intake: a, onShed: () => shed.push('t') });
  ta.charge(450); // over the 400 per-agent cap, total far below 1000
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(shed, ['t']);
});

test('reapplyPause pauses a reconnected socket while the connection is still paused', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  budget.reapplyPause('a');
  assert.equal(a.paused, 0, 'not paused: nothing to reapply');
  const release = ta.charge(500);
  assert.equal(a.paused, 1);
  budget.reapplyPause('a'); // the agent reconnected on a fresh, unpaused socket
  assert.equal(a.paused, 2, 'the new socket is paused too');
  release();
  budget.reapplyPause('a');
  assert.equal(a.paused, 2, 'resumed: nothing to reapply');
  budget.reapplyPause('unknown');
});

test('a release that runs after dispose does not subtract the bytes twice', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const b = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  const tb = budget.registerTask({ agentId: 'b', taskId: 't2', intake: b, onShed: () => {} });
  tb.charge(300);
  const late = ta.charge(200);
  ta.dispose();
  late();
  assert.equal(budget.residentBytes, 300);
  assert.equal(budget.agentResidentBytes('b'), 300);
});

test('resume only after both tiers fall to the low-water mark (hysteresis)', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });

  const r1 = ta.charge(300);
  const r2 = ta.charge(200); // 500 > 400 -> paused
  assert.equal(a.paused, 1);
  r2(); // back to 300, still > 200 (= 400*0.5 low-water) -> stay paused
  assert.equal(a.resumed, 0, 'above low-water: still paused');
  r1(); // back to 0 <= 200 -> resume
  assert.equal(a.resumed, 1);
  assert.equal(budget.isPaused('a'), false);
});

test('pause deadline sheds the task holding the most resident bytes, then resumes', async () => {
  const budget = new ResidentArtifactBudget(config({ pauseDeadlineMs: 20 }));
  const a = recordingIntake();
  const shed: string[] = [];
  const big = budget.registerTask({ agentId: 'a', taskId: 'big', intake: a, onShed: () => shed.push('big') });
  const small = budget.registerTask({ agentId: 'a', taskId: 'small', intake: a, onShed: () => shed.push('small') });

  small.charge(100);
  big.charge(350); // a=450 > 400 -> paused, deadline armed
  assert.equal(a.paused, 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(shed, ['big'], 'the biggest task on the connection is shed');
  assert.equal(a.resumed, 1, 'the socket is resumed after shedding');
});

test('dispose releases a task\'s charges and resumes if it was the last', () => {
  const budget = new ResidentArtifactBudget(config());
  const a = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  ta.charge(500); // paused
  assert.equal(a.paused, 1);
  assert.equal(budget.residentBytes, 500);
  ta.dispose();
  assert.equal(budget.residentBytes, 0, 'dispose zeroes outstanding charges');
  assert.equal(a.resumed, 1, 'last task gone -> socket resumed');
  assert.equal(budget.agentResidentBytes('a'), 0);
});

test('a disabled budget (cap 0) never pauses', () => {
  const budget = new ResidentArtifactBudget(config({ processCapBytes: 0 }));
  assert.equal(budget.enabled, false);
  const a = recordingIntake();
  const ta = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  const release = ta.charge(10_000);
  assert.equal(a.paused, 0);
  assert.equal(budget.residentBytes, 0, 'disabled budget charges nothing');
  release();
});

test('env config defaults are sane', () => {
  const c = residentBudgetConfigFromEnv({});
  assert.ok(c.processCapBytes > c.perAgentCapBytes, 'process cap exceeds per-agent cap');
  assert.ok(c.resumeFraction > 0 && c.resumeFraction < 1);
  assert.ok(c.pauseDeadlineMs > 0 && c.pauseDeadlineMs <= 20_000, 'deadline shorter than the client heartbeat');
  assert.equal(residentBudgetConfigFromEnv({ VICOOP_ARTIFACT_PAUSE_DEADLINE_MS: '600000' }).pauseDeadlineMs, 20_000, 'an oversized deadline is clamped');
});

test('two live executions of the same task id are tracked separately', () => {
  const budget = new ResidentArtifactBudget(config({ perAgentCapBytes: 100 }));
  const a = recordingIntake();
  const earlier = budget.registerTask({ agentId: 'a', taskId: 't', intake: a, onShed: () => {} });
  const later = budget.registerTask({ agentId: 'a', taskId: 't', intake: a, onShed: () => {} });

  earlier.dispose(); // the superseded run winds down while the new one is live
  assert.equal(budget.stats().connections, 1, 'the live run keeps the connection tracked');
  const release = later.charge(500);
  assert.equal(a.paused, 1, 'the live run is still paced by the per-agent cap');
  assert.equal(budget.isPaused('a'), true);
  release();
  assert.equal(a.resumed, 1);
  later.dispose();
  assert.equal(budget.stats().connections, 0);
  assert.equal(budget.residentBytes, 0);
});

test('a stale task disposing late does not untrack a newer connection entry', () => {
  const budget = new ResidentArtifactBudget(config({ perAgentCapBytes: 100 }));
  const a = recordingIntake();
  const first = budget.registerTask({ agentId: 'a', taskId: 't1', intake: a, onShed: () => {} });
  first.dispose();
  const second = budget.registerTask({ agentId: 'a', taskId: 't2', intake: a, onShed: () => {} });
  first.dispose(); // idempotent, and must not touch the entry `second` lives on
  const release = second.charge(500);
  assert.equal(a.paused, 1);
  release();
  assert.equal(a.resumed, 1);
});
