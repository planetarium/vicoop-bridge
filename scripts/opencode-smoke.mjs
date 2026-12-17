// Run against a registered OpenCode agent's unversioned A2A URL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const endpoint = process.argv[2];
assert.ok(endpoint, 'Usage: node scripts/opencode-smoke.mjs <bridge>/agents/<agent-id>');
const headers = process.env.A2A_BEARER_TOKEN
  ? { Authorization: `Bearer ${process.env.A2A_BEARER_TOKEN}` } : {};
const marker = `opencode-${randomUUID()}`;
const response = await fetch(endpoint, {
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
  signal: AbortSignal.timeout(120_000),
  body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'message/stream',
    params: { message: { messageId: randomUUID(), role: 'user',
      parts: [{ kind: 'text', text: `Reply with exactly this text: ${marker}` }] } },
  }),
});
assert.equal(response.status, 200);
assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
const events = (await response.text()).split('\n')
  .filter(line => line.startsWith('data:'))
  .map(line => {
    const { result, error } = JSON.parse(line.slice(5));
    assert.equal(error, undefined);
    return result;
  });
const artifact = events.findIndex(e => e.artifact?.name === 'opencode-message' &&
  e.artifact.parts.some(p => p.text?.includes(marker)));
assert.ok(artifact >= 0, 'Missing streamed OpenCode reply');
const completed = events.findIndex(e => e.final && e.status?.state === 'completed' &&
  e.status.message?.parts.some(p => p.text?.includes(marker)));
assert.ok(completed > artifact, 'Expected completion with the reply after the artifact');
console.log(`OpenCode replied with ${marker} and completed task ${events[completed].taskId}`);
