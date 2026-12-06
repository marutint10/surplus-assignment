export interface Environment {
  DATABASE_URL: string;
  PORT: number;
  MAX_ATTEMPTS: number;
  WORKER_ID?: string;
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

  const rawPort = input.PORT ?? '3000';
  const port =
    typeof rawPort === 'string' && /^\d+$/.test(rawPort)
      ? Number(rawPort)
      : NaN;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }

  const rawMaxAttempts = input.MAX_ATTEMPTS ?? '5';
  const maxAttempts =
    typeof rawMaxAttempts === 'string' && /^\d+$/.test(rawMaxAttempts)
      ? Number(rawMaxAttempts)
      : NaN;

  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 2_147_483_647
  ) {
    throw new Error('MAX_ATTEMPTS must be a positive PostgreSQL integer');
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
  };
}
