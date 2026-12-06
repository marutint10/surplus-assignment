import {
  InternalServerErrorException,
  type Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DrizzleQueryError } from 'drizzle-orm';

const unavailableCodes = new Set([
  '57P01',
  '57P02',
  '57P03',
  '53300',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

export function databaseError(error: unknown): {
  code: string;
  message: string;
} {
  const cause: unknown =
    error instanceof DrizzleQueryError ? error.cause : error;
  if (!(cause instanceof Error)) return { code: '', message: '' };
  const code =
    'code' in cause && typeof cause.code === 'string' ? cause.code : '';
  return { code, message: cause.message };
}

export function failDatabaseOperation(error: unknown, logger: Logger): never {
  const { code, message } = databaseError(error);
  if (
    code.startsWith('08') ||
    unavailableCodes.has(code) ||
    /^(Connection terminated|timeout exceeded when trying to connect|Query read timeout)/.test(
      message,
    ) ||
    (code === '55000' &&
      message.endsWith('is not currently accepting connections'))
  ) {
    throw new ServiceUnavailableException('PostgreSQL unavailable');
  }

  // Drizzle errors may include bound parameters with the complete payload.
  logger.error(
    `Webhook database operation failed (${code || 'unknown error code'})`,
  );
  throw new InternalServerErrorException('Webhook database operation failed');
}
