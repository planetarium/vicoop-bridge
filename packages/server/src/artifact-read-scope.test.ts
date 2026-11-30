import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  currentArtifactReadScope, iterateInArtifactReadScope, openArtifactReadScope, releaseHeldArtifactRead,
} from './artifact-read-scope.js';

test('a held reservation is released when the scope closes', () => {
  const scope = openArtifactReadScope();
  let released = 0;
  scope.run(() => currentArtifactReadScope()!.hold(() => { released++; }));
  assert.equal(released, 0, 'held while the response is being built');
  scope.close();
  assert.equal(released, 1);
  scope.close();
  assert.equal(released, 1, 'released once');
});

test('a scope holds one reservation at a time, so a request cannot wait on itself', () => {
  const scope = openArtifactReadScope();
  const log: string[] = [];
  scope.run(() => {
    currentArtifactReadScope()!.hold(() => log.push('first'));
    releaseHeldArtifactRead(); // what the store does before acquiring again
    assert.deepEqual(log, ['first']);
    currentArtifactReadScope()!.hold(() => log.push('second'));
    currentArtifactReadScope()!.hold(() => log.push('third'));
  });
  assert.deepEqual(log, ['first', 'second']);
  scope.close();
  assert.deepEqual(log, ['first', 'second', 'third']);
});

test('holding after close releases immediately', () => {
  const scope = openArtifactReadScope();
  scope.close();
  let released = 0;
  scope.hold(() => { released++; });
  assert.equal(released, 1);
});

test('outside a scope there is nothing to hold or release', () => {
  assert.equal(currentArtifactReadScope(), undefined);
  releaseHeldArtifactRead();
});

test('a wrapped event stream runs every step inside the scope, whoever pulls it', async () => {
  const scope = openArtifactReadScope();
  scope.streaming = true;
  const seen: (boolean | undefined)[] = [];
  async function* events() {
    seen.push(currentArtifactReadScope()?.streaming);
    yield 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    seen.push(currentArtifactReadScope()?.streaming);
    yield 2;
  }
  const out: number[] = [];
  // Pulled from outside the scope, as a response body is.
  for await (const value of iterateInArtifactReadScope(scope, events())) out.push(value);
  assert.deepEqual(out, [1, 2]);
  assert.deepEqual(seen, [true, true]);
  assert.equal(currentArtifactReadScope(), undefined);
});

test('reads of one request run one after another', async () => {
  const scope = openArtifactReadScope();
  const order: string[] = [];
  const read = (name: string, ms: number) => scope.exclusive(async () => {
    order.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`${name}:end`);
    return name;
  });
  const results = await Promise.all([read('a', 10), read('b', 1)]);
  assert.deepEqual(results, ['a', 'b']);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end']);
  await assert.rejects(scope.exclusive(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await scope.exclusive(async () => 'after'), 'after', 'a failed read does not block the next');
});
