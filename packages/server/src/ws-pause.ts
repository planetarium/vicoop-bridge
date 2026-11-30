// Reason-counted pause for a WebSocket's intake (issue #640).
//
// Two independent controllers stop reading from an agent's socket: the
// resident-artifact budget (frames waiting to be stored) and the ingress
// assembly budget (messages still arriving). Each may pause and resume the
// same socket, and neither may undo the other's pause. The socket is paused
// while at least one reason holds, and resumed when the last one is dropped.

export type PauseReason = 'resident' | 'ingress';

interface Pausable {
  pause?: () => void;
  resume?: () => void;
}

const reasons = new WeakMap<object, Set<PauseReason>>();

export function pauseFor(socket: Pausable, reason: PauseReason): void {
  let held = reasons.get(socket);
  if (!held) reasons.set(socket, (held = new Set()));
  held.add(reason);
  // Pausing an already-paused socket is harmless.
  socket.pause?.();
}

export function resumeFor(socket: Pausable, reason: PauseReason): void {
  const held = reasons.get(socket);
  if (!held?.delete(reason)) return;
  if (held.size === 0) socket.resume?.();
}

export function isPausedFor(socket: Pausable, reason: PauseReason): boolean {
  return reasons.get(socket)?.has(reason) === true;
}
