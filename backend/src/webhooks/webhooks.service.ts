import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DrizzleQueryError, eq, sql } from 'drizzle-orm';
import type { Environment } from '../config/environment';
import { DatabaseService } from '../database/database.service';
import { webhookEvents } from '../database/schema';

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

function databaseError(error: unknown): { code: string; message: string } {
  const cause: unknown =
    error instanceof DrizzleQueryError ? error.cause : error;
  if (!(cause instanceof Error)) {
    return { code: '', message: '' };
  }
  const code =
    'code' in cause && typeof cause.code === 'string' ? cause.code : '';
  return { code, message: cause.message };
}

function isUnrepresentablePayload(error: unknown): boolean {
  const { code, message } = databaseError(error);
  // JSONB/text cannot store every JSON string. B-tree entries also have a size limit.
  return (
    code === '22P05' ||
    code === '22021' ||
    code === '22003' ||
    (code === '22P02' &&
      message.startsWith('invalid input syntax for type json')) ||
    (code === '54000' && /index row (size|requires)/.test(message))
  );
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly maxAttempts: number;

  constructor(
    private readonly database: DatabaseService,
    config: ConfigService<Environment, true>,
  ) {
    this.maxAttempts = config.getOrThrow('MAX_ATTEMPTS', { infer: true });
  }

  async accept(
    eventId: string,
    json: string,
    type: string | undefined,
  ): Promise<void> {
    if (type !== undefined) {
      try {
        await this.database.db
          .insert(webhookEvents)
          // Let PostgreSQL parse the bound JSON without rounding numbers in JavaScript.
          .values({
            eventId,
            type,
            payload: sql`${json}::jsonb`,
            maxAttempts: this.maxAttempts,
          })
          .onConflictDoNothing({ target: webhookEvents.eventId });
        return;
      } catch (error: unknown) {
        if (!isUnrepresentablePayload(error)) {
          this.failDatabaseOperation(error);
        }
      }
    }

    // This separate read sees committed rows and cannot change the accepted event.
    const [existing] = await this.database.db
      .select({ eventId: webhookEvents.eventId })
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, eventId))
      .limit(1)
      .catch((error: unknown) => {
        if (isUnrepresentablePayload(error)) {
          throw new BadRequestException(
            'eventId cannot be stored in PostgreSQL',
          );
        }
        return this.failDatabaseOperation(error);
      });

    if (!existing) {
      throw new BadRequestException(
        type === undefined
          ? 'type and data.orderId must be nonblank strings'
          : 'Payload cannot be stored in PostgreSQL',
      );
    }
  }

  private failDatabaseOperation(error: unknown): never {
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

    // Drizzle's query error can include the complete payload in its parameters.
    this.logger.error(
      `Webhook database operation failed (${code || 'unknown error code'})`,
    );
    throw new InternalServerErrorException('Webhook database operation failed');
  }
}
