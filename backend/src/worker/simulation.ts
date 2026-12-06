import { setTimeout as delay } from 'node:timers/promises';

type Simulation =
  | { kind: 'ok' | 'always_fail' }
  | { kind: 'slow' | 'fail_then_succeed'; count: number };

export type ProcessingOutcome = { orderId: string } | { error: string };

export function parseSimulation(value: unknown): Simulation | undefined {
  if (value === 'ok' || value === 'always_fail') {
    return { kind: value };
  }
  if (typeof value !== 'string') return;

  const match = /^(slow|fail_then_succeed):([0-9]+)$/.exec(value);
  if (!match || match[0] !== value) return;
  const count = Number(match[2]);
  if (Number.isSafeInteger(count)) {
    return { kind: match[1] === 'slow' ? 'slow' : 'fail_then_succeed', count };
  }
}

export function backoffMs(slots: number, base: number, cap: number): number {
  // All supported backoff caps fit in a signed 32-bit integer.
  return Math.min(cap, base * 2 ** Math.min(31, slots - 1));
}

export async function processPayload(
  payload: Record<string, unknown>,
  attemptNumber: number,
  signal: AbortSignal,
): Promise<ProcessingOutcome> {
  signal.throwIfAborted();
  const data = payload.data;
  if (
    typeof data !== 'object' ||
    data === null ||
    !('orderId' in data) ||
    typeof data.orderId !== 'string' ||
    !data.orderId.trim()
  ) {
    return { error: 'Invalid order data' };
  }
  const simulation = parseSimulation('simulate' in data ? data.simulate : 'ok');
  if (!simulation) return { error: 'Invalid processing simulation' };

  if (
    simulation.kind === 'always_fail' ||
    (simulation.kind === 'fail_then_succeed' &&
      attemptNumber <= simulation.count)
  ) {
    return { error: 'Simulated processing failure' };
  }
  if (simulation.kind === 'slow') {
    // Work in whole seconds so the original safe integer is never multiplied past its range.
    let remaining = simulation.count;
    while (remaining > 0) {
      const chunk = Math.min(remaining, 2_147_483);
      await delay(chunk * 1_000, undefined, { signal });
      remaining -= chunk;
    }
  }
  return { orderId: data.orderId };
}
