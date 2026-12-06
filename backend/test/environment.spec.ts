import { validateEnvironment } from '../src/config/environment';

const databaseUrl = 'postgresql://surpluss:surpluss@localhost:5432/surpluss';

describe('validateEnvironment', () => {
  it('defaults the HTTP port and permits the API to omit the worker ID', () => {
    expect(validateEnvironment({ DATABASE_URL: databaseUrl })).toEqual({
      DATABASE_URL: databaseUrl,
      PORT: 3000,
    });
  });

  it('parses the port and trims the worker ID', () => {
    expect(
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        PORT: '8080',
        WORKER_ID: ' worker-1 ',
      }),
    ).toEqual({ DATABASE_URL: databaseUrl, PORT: 8080, WORKER_ID: 'worker-1' });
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
});
