import {
  backoffMs,
  parseSimulation,
  processPayload,
} from '../src/worker/simulation';

describe('worker simulation', () => {
  const signal = new AbortController().signal;
  const data = { orderId: ' ORD ' };

  it.each([
    null,
    2,
    {},
    ' slow:2',
    'slow:2\n',
    'slow:-1',
    'slow:1.2',
    'slow:9007199254740992',
    'fail_then_succeed:',
    'unknown',
  ])('rejects invalid simulation %p', (value) => {
    expect(parseSimulation(value)).toBeUndefined();
  });

  it.each([undefined, 'ok', 'slow:0', 'fail_then_succeed:0'])(
    'preserves the order ID on success for %p',
    async (simulate) => {
      const payload = {
        data: simulate === undefined ? data : { ...data, simulate },
      };
      await expect(processPayload(payload, 1, signal)).resolves.toEqual({
        orderId: ' ORD ',
      });
    },
  );

  it('uses the lifetime ordinal and identifies ordinary processing failures', async () => {
    const payload = { data: { ...data, simulate: 'fail_then_succeed:2' } };
    await expect(processPayload(payload, 2, signal)).resolves.toEqual({
      error: 'Simulated processing failure',
    });
    await expect(processPayload(payload, 3, signal)).resolves.toEqual({
      orderId: ' ORD ',
    });
    await expect(
      processPayload(
        { data: { ...data, simulate: 'always_fail' } },
        99,
        signal,
      ),
    ).resolves.toHaveProperty('error');
    await expect(
      processPayload({ data: { ...data, simulate: null } }, 1, signal),
    ).resolves.toEqual({ error: 'Invalid processing simulation' });
  });

  it('accepts a safe slow duration larger than a single Node timer and remains cancellable', async () => {
    const controller = new AbortController();
    const simulate = 'slow:9007199254740991';
    expect(parseSimulation(simulate)).toEqual({
      kind: 'slow',
      count: Number.MAX_SAFE_INTEGER,
    });
    const running = processPayload(
      { data: { ...data, simulate } },
      1,
      controller.signal,
    );
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('retry backoff', () => {
  it.each([
    [1, 1000],
    [2, 2000],
    [3, 4000],
    [30, 30000],
    [2_147_483_647, 30000],
  ])('caps exponential backoff for slot count %d', (slots, expected) =>
    expect(backoffMs(slots, 1000, 30000)).toBe(expected),
  );
});
