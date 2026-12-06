import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { failDatabaseOperation } from '../database/database-errors';
import { DatabaseService } from '../database/database.service';
import {
  processedOrders,
  processingAttempts,
  webhookEvents,
} from '../database/schema';
import type {
  ListWebhooksQuery,
  WebhookAcceptedResponse,
  WebhookDetailResponse,
  WebhookListResponse,
  WebhookSummaryResponse,
} from './webhook-operations.dto';

const summaryFields = {
  eventId: webhookEvents.eventId,
  type: webhookEvents.type,
  status: webhookEvents.status,
  attemptCount: webhookEvents.attemptCount,
  attemptsInCycle: webhookEvents.attemptsInCycle,
  maxAttempts: webhookEvents.maxAttempts,
  nextAttemptAt: webhookEvents.nextAttemptAt,
  createdAt: webhookEvents.createdAt,
  updatedAt: webhookEvents.updatedAt,
  completedAt: webhookEvents.completedAt,
  lastError: webhookEvents.lastError,
};

type SummaryRow = Pick<
  typeof webhookEvents.$inferSelect,
  keyof typeof summaryFields
>;

function serializeSummary(row: SummaryRow): WebhookSummaryResponse {
  return {
    ...row,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

declare global {
  interface JSON {
    rawJSON(text: string): object;
  }
}

function parsePayload(json: string): Record<string, unknown> {
  // JSONB is read as text so Nest can serialize original JSON numbers without rounding.
  const payload: unknown = JSON.parse(
    json,
    (_key: string, value: unknown, context?: { source: string }) =>
      typeof value === 'number' && context
        ? JSON.rawJSON(context.source)
        : value,
  );

  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw new Error('Expected a stored webhook object');
  }
  return { ...payload };
}

@Injectable()
export class WebhookOperationsService {
  private readonly logger = new Logger(WebhookOperationsService.name);

  constructor(private readonly database: DatabaseService) {}

  async list({
    limit,
    offset,
    status,
  }: ListWebhooksQuery): Promise<WebhookListResponse> {
    const rows = await this.database.db
      .select(summaryFields)
      .from(webhookEvents)
      .where(
        status === undefined ? undefined : eq(webhookEvents.status, status),
      )
      .orderBy(desc(webhookEvents.createdAt), desc(webhookEvents.id))
      .limit(limit + 1)
      .offset(offset)
      .catch((error: unknown) => failDatabaseOperation(error, this.logger));

    return {
      events: rows.slice(0, limit).map(serializeSummary),
      limit,
      offset,
      hasMore: rows.length > limit,
    };
  }

  async detail(eventId: string): Promise<WebhookDetailResponse> {
    const detail = await this.transaction('snapshot', async (db) => {
      const [row] = await db
        .select({
          summary: summaryFields,
          payload: sql<string>`${webhookEvents.payload}::text`,
          processedOrder: {
            eventId: processedOrders.eventId,
            orderId: processedOrders.orderId,
            processedAt: processedOrders.processedAt,
          },
        })
        .from(webhookEvents)
        .leftJoin(
          processedOrders,
          eq(processedOrders.eventId, webhookEvents.eventId),
        )
        .where(eq(webhookEvents.eventId, eventId));
      if (!row) return undefined;

      const attempts = await db
        .select({
          attemptNumber: processingAttempts.attemptNumber,
          workerId: processingAttempts.workerId,
          startedAt: processingAttempts.startedAt,
          finishedAt: processingAttempts.finishedAt,
          result: processingAttempts.result,
          error: processingAttempts.error,
        })
        .from(processingAttempts)
        .where(eq(processingAttempts.eventId, eventId))
        .orderBy(asc(processingAttempts.attemptNumber));

      return { ...row, attempts };
    });

    if (!detail) throw new NotFoundException('Webhook event not found');
    const { summary, payload, attempts, processedOrder } = detail;
    return {
      ...serializeSummary(summary),
      payload: parsePayload(payload),
      attempts: attempts.map((attempt) => ({
        ...attempt,
        startedAt: attempt.startedAt.toISOString(),
        finishedAt: attempt.finishedAt?.toISOString() ?? null,
      })),
      processedOrder: processedOrder
        ? {
            ...processedOrder,
            processedAt: processedOrder.processedAt.toISOString(),
          }
        : null,
    };
  }

  async retry(
    eventId: string,
    expectedAttemptCount: number,
  ): Promise<WebhookAcceptedResponse> {
    const outcome = await this.transaction('retry', async (db) => {
      // READ COMMITTED rechecks the row after another retry or worker releases it.
      const [event] = await db
        .select({
          id: webhookEvents.id,
          status: webhookEvents.status,
          attemptCount: webhookEvents.attemptCount,
        })
        .from(webhookEvents)
        .where(eq(webhookEvents.eventId, eventId))
        .for('update');
      if (!event) return 'missing';
      if (
        event.status !== 'failed' ||
        event.attemptCount !== expectedAttemptCount
      )
        return 'conflict';

      const [order] = await db
        .select({ eventId: processedOrders.eventId })
        .from(processedOrders)
        .where(eq(processedOrders.eventId, eventId));
      if (order) {
        this.logger.error(
          'Retry invariant violation: failed event already has a business row',
        );
        throw new Error('Failed event has a business row');
      }

      const updated = await db
        .update(webhookEvents)
        .set({
          status: 'pending',
          attemptsInCycle: 0,
          nextAttemptAt: sql`statement_timestamp()`,
          updatedAt: sql`statement_timestamp()`,
          lastError: null,
        })
        .where(
          and(
            eq(webhookEvents.id, event.id),
            eq(webhookEvents.status, 'failed'),
            eq(webhookEvents.attemptCount, expectedAttemptCount),
          ),
        )
        .returning({ id: webhookEvents.id });

      if (updated.length !== 1) {
        this.logger.error(
          'Retry invariant violation: expected one updated event',
        );
        throw new Error('Expected one updated event');
      }
      return 'accepted';
    });

    if (outcome === 'missing')
      throw new NotFoundException('Webhook event not found');
    if (outcome === 'conflict') {
      throw new ConflictException(
        'Retry requires a failed event with the expected attempt count',
      );
    }
    return { eventId, accepted: true };
  }

  private async transaction<T>(
    mode: 'snapshot' | 'retry',
    work: (db: NodePgDatabase) => Promise<T>,
  ): Promise<T> {
    const client = await this.database
      .checkout()
      .catch((error: unknown) => failDatabaseOperation(error, this.logger));
    let committed = false;
    let connectionError: Error | undefined;
    const onError = (error: Error) => {
      connectionError = error;
    };
    const checkConnection = () => {
      if (connectionError) throw connectionError;
    };
    client.on('error', onError);
    try {
      const begin = await client.query(
        mode === 'snapshot'
          ? 'BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY'
          : 'BEGIN ISOLATION LEVEL READ COMMITTED',
      );
      if (begin.command !== 'BEGIN')
        throw new Error('Transaction start not confirmed');
      checkConnection();
      const result = await work(drizzle(client));
      checkConnection();
      const commit = await client.query('COMMIT');
      checkConnection();
      if (commit.command !== 'COMMIT')
        throw new Error('Transaction commit not confirmed');
      committed = true;
      return result;
    } catch (error: unknown) {
      return failDatabaseOperation(error, this.logger);
    } finally {
      // End failed or uncertain sessions so an open transaction cannot return to the pool.
      client.release(!committed);
      client.off('error', onError);
    }
  }
}
