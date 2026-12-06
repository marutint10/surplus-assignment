import { validateEnvironment } from '../src/config/environment';

const databaseUrl = 'postgresql://surpluss:surpluss@localhost:5432/surpluss';

describe('validateEnvironment', () => {
  it('defaults the HTTP port and permits the API to omit the worker ID', () => {
    expect(validateEnvironment({ DATABASE_URL: databaseUrl })).toEqual({
      DATABASE_URL: databaseUrl,
      PORT: 3000,
      MAX_ATTEMPTS: 5,
      WORKER_POLL_MS: 250,
      RETRY_BASE_MS: 1000,
      RETRY_MAX_MS: 30000,
    });
  });

  it('parses the port and trims the worker ID', () => {
    expect(
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        PORT: '8080',
        WORKER_ID: ' worker-1 ',
      }),
    ).toEqual({
      DATABASE_URL: databaseUrl,
      PORT: 8080,
      MAX_ATTEMPTS: 5,
      WORKER_ID: 'worker-1',
      WORKER_POLL_MS: 250,
      RETRY_BASE_MS: 1000,
      RETRY_MAX_MS: 30000,
    });
  });

  it.each([undefined, 'not-a-url', 'https://example.com', 'postgresql:///db'])(
    'rejects the database URL %s',
    (value) => {
      expect(() => validateEnvironment({ DATABASE_URL: value })).toThrow(
        'DATABASE_URL',
      );
    },
  );

  it.each(['0', '65536', '3.5', '1e3', ''])('rejects port %s', (value) => {
    expect(() =>
      validateEnvironment({ DATABASE_URL: databaseUrl, PORT: value }),
    ).toThrow('PORT');
  });

  it('rejects a blank worker ID', () => {
    expect(() =>
      validateEnvironment({ DATABASE_URL: databaseUrl, WORKER_ID: ' ' }),
    ).toThrow('WORKER_ID');
  });

  it.each(['1', '7', '2147483647'])('accepts MAX_ATTEMPTS=%s', (value) => {
    expect(
      validateEnvironment({ DATABASE_URL: databaseUrl, MAX_ATTEMPTS: value })
        .MAX_ATTEMPTS,
    ).toBe(Number(value));
  });

  it.each(['0', '-1', '2.5', '2e1', '2147483648', ''])(
    'rejects MAX_ATTEMPTS=%s',
    (value) => {
      expect(() =>
        validateEnvironment({ DATABASE_URL: databaseUrl, MAX_ATTEMPTS: value }),
      ).toThrow('MAX_ATTEMPTS');
    },
  );

  it('validates worker interval and backoff bounds', () => {
    expect(
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        WORKER_POLL_MS: '15',
        RETRY_BASE_MS: '5',
        RETRY_MAX_MS: '5',
      }),
    ).toMatchObject({ WORKER_POLL_MS: 15, RETRY_BASE_MS: 5, RETRY_MAX_MS: 5 });
    expect(() =>
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        RETRY_BASE_MS: '10',
        RETRY_MAX_MS: '9',
      }),
    ).toThrow('RETRY_MAX_MS');
    expect(() =>
      validateEnvironment({ DATABASE_URL: databaseUrl, RETRY_BASE_MS: '0' }),
    ).toThrow('RETRY_BASE_MS');
    expect(() =>
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        WORKER_POLL_MS: '2147483648',
      }),
    ).toThrow('WORKER_POLL_MS');
  });
});
