// Request scope for reads of offloaded artifact bytes (issue #640).
//
// Two things about a read depend on the request it happens in, and the task
// store cannot see either on its own:
//
//   * How long the bytes stay in memory. The read gate bounds how many
//     rehydrated bytes exist at once, but a rehydrated task outlives the
//     fetch: it is still in memory while the response is serialized. Inside a
//     scope the gate's reservation is held until the scope closes (the response
//     has been built) instead of being released when the fetch returns.
//   * Whether anyone reads the bytes. On a streaming request the SDK writes
//     the task once per event and looks only at the status that comes back;
//     the bytes reach the client through the stream itself. Reading every blob
//     back on each of those writes would cost the task's whole artifact set,
//     per event. A scope marked `streaming` tells the store to skip it.
//
// Outside any scope (background work, tests) a read releases its reservation
// when the fetch returns and writes read bytes back, as before.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface ArtifactReadScope {
  // Set once the request turned out to be a stream.
  streaming: boolean;
  // Hold a gate reservation until the scope closes. A scope holds one at a
  // time: taking a new one releases the previous, so a request that reads
  // twice can never wait on its own earlier reservation.
  hold(release: () => void): void;
  // Release whatever is held; later `hold` calls release immediately.
  close(): void;
  // Run reads of one request one after another. A request that started two
  // reads at once would otherwise have the second wait for a reservation the
  // first is holding until the response is built — which never happens,
  // because the response needs the second.
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  run<T>(fn: () => T): T;
}

const storage = new AsyncLocalStorage<ArtifactReadScope>();

export function openArtifactReadScope(): ArtifactReadScope {
  let held: (() => void) | undefined;
  let closed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const scope: ArtifactReadScope = {
    streaming: false,
    hold(release) {
      if (closed) { release(); return; }
      const previous = held;
      held = release;
      previous?.();
    },
    close() {
      closed = true;
      const previous = held;
      held = undefined;
      previous?.();
    },
    exclusive(fn) {
      const result = tail.then(fn, fn);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    run: (fn) => storage.run(scope, fn),
  };
  return scope;
}

export function currentArtifactReadScope(): ArtifactReadScope | undefined {
  return storage.getStore();
}

// Release a reservation the scope is about to replace, before waiting for the
// next one. Without this a second read in the same request would queue behind
// the first read's reservation, which only that request can release.
export function releaseHeldArtifactRead(): void {
  storage.getStore()?.hold(() => {});
}

// Drive an event stream so that every step runs inside `scope`, whatever
// context the consumer pulls it from.
export function iterateInArtifactReadScope<T>(scope: ArtifactReadScope, events: AsyncGenerator<T>): AsyncGenerator<T> {
  const bound = {
    next: (...args: [] | [unknown]) => scope.run(() => events.next(...args)),
    return: (value: unknown) => scope.run(() => events.return(value)),
    throw: (err: unknown) => scope.run(() => events.throw(err)),
    [Symbol.asyncIterator](): AsyncGenerator<T> { return bound as AsyncGenerator<T>; },
  } as AsyncGenerator<T>;
  return bound;
}
