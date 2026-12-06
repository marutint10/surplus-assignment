import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, sql } from 'drizzle-orm';
import type { Environment } from '../config/environment';
import { DatabaseService } from '../database/database.service';
import {
  databaseError,
  failDatabaseOperation,
} from '../database/database-errors';
import { webhookEvents } from '../database/schema';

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
          failDatabaseOperation(error, this.logger);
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
        return failDatabaseOperation(error, this.logger);
      });

    if (!existing) {
      throw new BadRequestException(
        type === undefined
          ? 'type and data.orderId must be nonblank strings'
          : 'Payload cannot be stored in PostgreSQL',
      );
    }
  }
}
