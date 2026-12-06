export interface Environment {
  DATABASE_URL: string;
  PORT: number;
  MAX_ATTEMPTS: number;
  WORKER_ID?: string;
  WORKER_POLL_MS: number;
  RETRY_BASE_MS: number;
  RETRY_MAX_MS: number;
}

function positiveInteger(
  input: unknown,
  name: string,
  upperBound: number,
): number {
  const value =
    typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > upperBound) {
    throw new Error(`${name} must be an integer between 1 and ${upperBound}`);
  }
  return value;
}

export function validateEnvironment(
  input: Record<string, unknown>,
): Environment {
  const databaseUrl = input.DATABASE_URL;
  const url = typeof databaseUrl === 'string' ? URL.parse(databaseUrl) : null;

  if (
    typeof databaseUrl !== 'string' ||
    !url?.hostname ||
    !['postgres:', 'postgresql:'].includes(url.protocol)
  ) {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL');
  }

  const port = positiveInteger(input.PORT ?? '3000', 'PORT', 65_535);
  const maxAttempts = positiveInteger(
    input.MAX_ATTEMPTS ?? '5',
    'MAX_ATTEMPTS',
    2_147_483_647,
  );
  const pollMs = positiveInteger(
    input.WORKER_POLL_MS ?? '250',
    'WORKER_POLL_MS',
    2_147_483_647,
  );
  const retryBaseMs = positiveInteger(
    input.RETRY_BASE_MS ?? '1000',
    'RETRY_BASE_MS',
    2_147_483_647,
  );
  const retryMaxMs = positiveInteger(
    input.RETRY_MAX_MS ?? '30000',
    'RETRY_MAX_MS',
    2_147_483_647,
  );
  if (retryMaxMs < retryBaseMs) {
    throw new Error('RETRY_MAX_MS must be at least RETRY_BASE_MS');
  }

  const workerId = input.WORKER_ID;

  if (
    workerId !== undefined &&
    (typeof workerId !== 'string' || !workerId.trim())
  ) {
    throw new Error('WORKER_ID must be a non-empty string');
  }

  return {
    DATABASE_URL: databaseUrl,
    PORT: port,
    MAX_ATTEMPTS: maxAttempts,
    WORKER_ID: workerId?.trim(),
    WORKER_POLL_MS: pollMs,
    RETRY_BASE_MS: retryBaseMs,
    RETRY_MAX_MS: retryMaxMs,
  };
}
