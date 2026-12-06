import { expect, test } from '@playwright/test';
import { createRequestQueue } from '../lib/polling';
import { decodeDetail } from '../lib/webhooks';

test('reads the original top-level payload without changing large JSON numbers', () => {
  const payload =
    '{"eventId":"example","nested":{"payload":[{"name":"}"}]},"amount":900719925474099315}';
  const detail = decodeDetail(
    '{"eventId":"example","lastError":"payload","payload":' + payload + ',"attempts":[]}',
  );
  expect(detail.eventId).toBe('example');
  expect(detail.payloadJson).toBe(payload);
  expect(detail.attempts).toEqual([]);
});

test('reads deeply nested accepted JSON without recursive serialization', () => {
  const payload = '{"nested":' + '['.repeat(12000) + 'null' + ']'.repeat(12000) + '}';
  expect(decodeDetail('{"payload":' + payload + '}').payloadJson).toBe(payload);
  expect(() => decodeDetail('{"payload":[]}')).toThrow('invalid payload');
});

test('serializes list, detail and retry work and continues after a rejected request', async () => {
  const enqueue = createRequestQueue();
  const calls: string[] = [];
  const first = Promise.withResolvers<void>();
  const list = enqueue(async () => {
    calls.push('list started');
    await first.promise;
    calls.push('list finished');
    throw new Error('offline');
  });
  const detail = enqueue(async () => {
    calls.push('detail');
  });
  const retry = enqueue(async () => {
    calls.push('retry');
  });
  await Promise.resolve();
  expect(calls).toEqual(['list started']);
  first.resolve();
  await expect(list).rejects.toThrow('offline');
  await Promise.all([detail, retry]);
  expect(calls).toEqual(['list started', 'list finished', 'detail', 'retry']);
});
