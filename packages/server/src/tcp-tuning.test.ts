import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTcpReceiveBufferCap } from './tcp-tuning.js';

function fakeProc(initial: string, failWrite = false) {
  const state = { value: initial, writes: [] as string[] };
  return {
    state,
    read: () => state.value,
    write: (_path: string, value: string) => {
      if (failWrite) throw new Error('EROFS: read-only file system');
      state.writes.push(value);
      state.value = value;
    },
  };
}

test('lowers the maximum and leaves min and default alone when they fit', () => {
  const proc = fakeProc('4096\t131072\t6291456\n');
  applyTcpReceiveBufferCap({ VICOOP_TCP_RMEM_MAX_BYTES: '1048576' }, proc);
  assert.deepEqual(proc.state.writes, ['4096 131072 1048576']);
});

test('clamps the default when it is above the cap', () => {
  const proc = fakeProc('4096 131072 6291456');
  applyTcpReceiveBufferCap({ VICOOP_TCP_RMEM_MAX_BYTES: '65536' }, proc);
  assert.deepEqual(proc.state.writes, ['4096 65536 65536']);
});

test('does nothing when unset, invalid, or already within the cap', () => {
  for (const env of [{}, { VICOOP_TCP_RMEM_MAX_BYTES: '' }, { VICOOP_TCP_RMEM_MAX_BYTES: '0' }, { VICOOP_TCP_RMEM_MAX_BYTES: 'abc' }]) {
    const proc = fakeProc('4096 131072 6291456');
    applyTcpReceiveBufferCap(env, proc);
    assert.deepEqual(proc.state.writes, []);
  }
  const small = fakeProc('4096 131072 524288');
  applyTcpReceiveBufferCap({ VICOOP_TCP_RMEM_MAX_BYTES: '1048576' }, small);
  assert.deepEqual(small.state.writes, [], 'never raises the maximum');
});

test('a read-only /proc/sys is tolerated', () => {
  const proc = fakeProc('4096 131072 6291456', true);
  assert.doesNotThrow(() => applyTcpReceiveBufferCap({ VICOOP_TCP_RMEM_MAX_BYTES: '1048576' }, proc));
  const unreadable = { read: () => { throw new Error('ENOENT'); }, write: () => {} };
  assert.doesNotThrow(() => applyTcpReceiveBufferCap({ VICOOP_TCP_RMEM_MAX_BYTES: '1048576' }, unreadable));
});
