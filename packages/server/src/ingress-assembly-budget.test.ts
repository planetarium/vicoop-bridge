import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IngressAssemblyBudget, ingressAssemblyConfigFromEnv, type IngressAssemblyBudgetConfig, type IngressEvictReason,
} from './ingress-assembly-budget.js';

const KiB = 1024;

function harness(over: Partial<IngressAssemblyBudgetConfig> = {}) {
  let clock = 0;
  const budget = new IngressAssemblyBudget(
    { processCapBytes: 1000 * KiB, preAuthCapBytes: 100 * KiB, runnerIdleMs: 5_000, runnerTurnMs: 30_000, ...over },
    () => clock,
  );
  const evicted: Array<{ name: string; reason: IngressEvictReason }> = [];
  const connect = (name: string, opts: { authed?: boolean; heldElsewhere?: () => boolean } = {}) => {
    const transport = { bytesRead: 0 };
    const state = { paused: false, pauses: 0, resumes: 0 };
    const conn = budget.track(transport, (reason) => evicted.push({ name, reason }), {
      pause: () => { state.paused = true; state.pauses++; },
      resume: () => { state.paused = false; state.resumes++; },
      ...(opts.heldElsewhere ? { heldElsewhere: opts.heldElsewhere } : {}),
    });
    if (opts.authed !== false) conn.markAuthenticated();
    return {
      conn, state,
      receive(bytes: number) { transport.bytesRead += bytes; conn.onData(); },
      complete() { conn.onMessage(); },
    };
  };
  return { budget, evicted, connect, tick(ms: number) { clock += ms; } };
}

test('pending bytes follow the transport and reset when a message completes', () => {
  const { budget, connect, evicted } = harness();
  const a = connect('a');
  a.receive(300 * KiB);
  a.receive(200 * KiB);
  assert.equal(a.conn.pendingBytes, 500 * KiB);
  assert.equal(budget.pendingBytes, 500 * KiB);
  a.complete();
  assert.equal(budget.pendingBytes, 0);
  a.receive(10 * KiB);
  assert.equal(budget.pendingBytes, 10 * KiB, 'counting restarts from the completed message');
  assert.deepEqual(evicted, []);
  assert.equal(a.state.pauses, 0);
});

test('an unauthenticated connection is closed once it exceeds the pre-auth cap', () => {
  const { budget, connect, evicted } = harness();
  const a = connect('a', { authed: false });
  a.receive(100 * KiB);
  assert.deepEqual(evicted, [], 'at the cap: allowed');
  a.receive(1);
  assert.deepEqual(evicted, [{ name: 'a', reason: 'pre_auth_oversize' }]);
  assert.equal(budget.pendingBytes, 0, 'its bytes no longer count');
  a.receive(500 * KiB);
  assert.equal(evicted.length, 1, 'evicted at most once');
  assert.equal(budget.pendingBytes, 0);
});

test('an authenticated connection may exceed the pre-auth cap', () => {
  const { connect, evicted } = harness();
  const a = connect('a');
  a.receive(600 * KiB);
  assert.deepEqual(evicted, []);
});

test('many senders at once are taken in one at a time, and nobody is closed', () => {
  const { budget, connect, evicted } = harness();
  const a = connect('a');
  const b = connect('b');
  const c = connect('c');
  a.receive(300 * KiB);
  b.receive(450 * KiB);
  c.receive(350 * KiB); // 1100 KiB: over the cap
  assert.deepEqual(evicted, []);
  assert.equal(budget.stats().saturated, true);
  assert.equal(b.state.paused, false, 'the one furthest along keeps reading');
  assert.equal(a.state.paused, true);
  assert.equal(c.state.paused, true);

  b.receive(100 * KiB);
  b.complete(); // 650 KiB left: still above the 500 KiB low-water mark
  assert.equal(c.state.paused, false, 'the next furthest along takes its turn');
  assert.equal(a.state.paused, true);
  assert.equal(b.state.paused, false, 'the one that just finished has nothing pending, so it is free');

  c.complete(); // 300 KiB left: under the low-water mark
  assert.equal(budget.stats().saturated, false);
  assert.equal(a.state.paused || b.state.paused || c.state.paused, false, 'everyone resumes');
  assert.deepEqual(evicted, []);
});

test('a connection with nothing pending is not paused, and waits only once it starts a message', () => {
  const { connect } = harness();
  const a = connect('a');
  const idle = connect('idle');
  a.receive(1100 * KiB);
  assert.equal(idle.state.paused, false, 'an idle agent can still answer its heartbeat');
  const late = connect('late');
  assert.equal(late.state.paused, false);
  late.receive(10 * KiB);
  assert.equal(late.state.paused, true, 'it waits its turn once it starts a message');
  a.complete();
  assert.equal(late.state.paused, false);
});

test('unauthenticated connections neither saturate intake nor are held up by it', () => {
  const { budget, connect, evicted } = harness({ preAuthProcessCapBytes: 400 * KiB });
  const honest = connect('honest');
  honest.receive(300 * KiB);
  const anon = Array.from({ length: 5 }, (_, i) => connect(`anon${i}`, { authed: false }));
  for (const c of anon.slice(0, 4)) c.receive(90 * KiB); // 360 KiB pre-auth, each under the 100 KiB cap
  assert.equal(budget.stats().saturated, false);
  assert.equal(honest.state.paused, false);
  assert.deepEqual(evicted, []);
  anon[4]!.receive(90 * KiB); // 450 KiB pre-auth: over their own process-wide cap
  assert.deepEqual((evicted as Array<{ reason: string }>).map((e) => e.reason), ['pre_auth_oversize']);
  assert.equal(honest.state.paused, false, 'authenticated agents are unaffected');

  // While authenticated intake is saturated, a newcomer can still say hello.
  const big = connect('big');
  big.receive(900 * KiB); // 1200 KiB authenticated
  assert.equal(budget.stats().saturated, true);
  const newcomer = connect('newcomer', { authed: false });
  newcomer.receive(5 * KiB);
  assert.equal(newcomer.state.paused, false);
});

test('bytes pending at authentication move to the authenticated total', () => {
  const { budget, connect } = harness();
  const a = connect('a', { authed: false });
  a.receive(50 * KiB);
  a.conn.markAuthenticated();
  a.receive(1000 * KiB);
  assert.equal(budget.pendingBytes, 1050 * KiB);
  assert.equal(budget.stats().saturated, true);
});

test('a runner that stops sending is closed and the next one takes over', () => {
  const { budget, connect, evicted, tick } = harness();
  const stalled = connect('stalled');
  const waiting = connect('waiting');
  stalled.receive(800 * KiB);
  waiting.receive(300 * KiB); // 1100 KiB; `stalled` is the runner
  assert.equal(waiting.state.paused, true);
  tick(4_000);
  budget.checkRunner();
  assert.deepEqual(evicted, [], 'not idle long enough yet');
  tick(1_000);
  budget.checkRunner();
  assert.deepEqual(evicted, [{ name: 'stalled', reason: 'stalled' }]);
  assert.equal(waiting.state.paused, false, 'its bytes are gone, so intake reopens');
  assert.equal(budget.pendingBytes, 300 * KiB);
});

test('a runner that trickles is closed when its turn runs out', () => {
  const { budget, connect, evicted, tick } = harness();
  const trickle = connect('trickle');
  const waiting = connect('waiting');
  trickle.receive(800 * KiB);
  waiting.receive(300 * KiB);
  for (let i = 0; i < 29; i++) { tick(1_000); trickle.receive(1); budget.checkRunner(); }
  assert.deepEqual(evicted, [], 'still within its turn');
  tick(1_000); trickle.receive(1); budget.checkRunner();
  assert.deepEqual(evicted, [{ name: 'trickle', reason: 'stalled' }]);
});

test('a runner held back by other backpressure is not blamed for the wait', () => {
  let held = true;
  const { budget, connect, evicted, tick } = harness();
  const runner = connect('runner', { heldElsewhere: () => held });
  const waiting = connect('waiting');
  runner.receive(800 * KiB);
  waiting.receive(300 * KiB);
  tick(60_000);
  budget.checkRunner();
  assert.deepEqual(evicted, []);
  held = false;
  tick(4_000);
  budget.checkRunner();
  assert.deepEqual(evicted, [], 'its turn started over when the other pause lifted');
  tick(1_000);
  budget.checkRunner();
  assert.deepEqual(evicted, [{ name: 'runner', reason: 'stalled' }]);
});

test('above the hard cap the largest holders are closed', () => {
  const { budget, connect, evicted } = harness({ hardCapBytes: 1500 * KiB });
  const a = connect('a');
  const b = connect('b');
  a.receive(900 * KiB);
  b.receive(400 * KiB); // 1300 KiB: saturated, a is the runner
  a.receive(300 * KiB); // 1600 KiB: over the hard cap
  assert.deepEqual(evicted, [{ name: 'a', reason: 'process_saturated' }]);
  assert.equal(budget.pendingBytes, 400 * KiB);
  assert.equal(b.state.paused, false);
});

test('control frames are discounted, so an idle connection never accumulates', () => {
  const { budget, connect, evicted } = harness();
  const idle = connect('idle');
  for (let i = 0; i < 20_000; i++) { // days of heartbeats with no message in between
    idle.receive(6);
    idle.conn.onControlFrame(6);
  }
  assert.equal(idle.conn.pendingBytes, 0);
  assert.equal(budget.pendingBytes, 0);
  assert.deepEqual(evicted, []);
});

test('a control frame inside a message discounts only its own bytes', () => {
  const { connect } = harness();
  const a = connect('a');
  a.receive(300 * KiB); // first part of a message
  a.receive(6);         // a ping in between
  a.conn.onControlFrame(6);
  assert.equal(a.conn.pendingBytes, 300 * KiB, 'the partly received message stays counted');
  a.conn.onControlFrame(10 * 1024 * KiB); // never discounts more than was read
  assert.equal(a.conn.pendingBytes, 0);
});

test('dispose stops tracking, returns the pending bytes and lifts its pause', () => {
  const { budget, connect, evicted } = harness();
  const a = connect('a');
  const b = connect('b');
  a.receive(800 * KiB);
  b.receive(300 * KiB);
  assert.equal(b.state.paused, true);
  b.conn.dispose();
  b.conn.dispose();
  assert.equal(b.state.paused, false);
  a.conn.dispose();
  assert.equal(budget.pendingBytes, 0);
  a.receive(900 * KiB);
  assert.equal(budget.pendingBytes, 0);
  assert.deepEqual(evicted, []);
  assert.equal(budget.stats().connections, 0);
  assert.equal(budget.stats().saturated, false);
});

test('a disabled budget (cap 0) tracks nothing', () => {
  const { budget, connect, evicted } = harness({ processCapBytes: 0 });
  const a = connect('a', { authed: false });
  a.receive(5000 * KiB);
  assert.equal(budget.enabled, false);
  assert.equal(budget.pendingBytes, 0);
  assert.deepEqual(evicted, []);
});

test('env config defaults are sane', () => {
  const c = ingressAssemblyConfigFromEnv({});
  assert.ok(c.processCapBytes >= 16 * 1024 * KiB, 'room for at least one maximum-size message');
  assert.ok(c.preAuthCapBytes > 0 && c.preAuthCapBytes < c.processCapBytes);
  assert.equal(ingressAssemblyConfigFromEnv({ VICOOP_INGRESS_ASSEMBLY_BUDGET_BYTES: '123' }).processCapBytes, 123);
});
