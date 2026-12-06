import { DatabaseError, type QueryResult } from 'pg';
import type { webhookEvents } from '../database/schema';
import { backoffMs, type ProcessingOutcome } from './simulation';
import type { WorkerSession } from './worker-session';

type EventRow = Pick<
  typeof webhookEvents.$inferSelect,
  | 'id'
  | 'eventId'
  | 'payload'
  | 'status'
  | 'attemptCount'
  | 'attemptsInCycle'
  | 'maxAttempts'
> & { due: boolean; hasOrder: boolean };

export type ClaimedEvent = Pick<
  EventRow,
  'id' | 'eventId' | 'payload' | 'attemptCount'
>;

export interface RetryPolicy {
  base: number;
  cap: number;
}

export class WorkerInvariantError extends Error {}

function expectOne(result: QueryResult, action: string): void {
  if (result.rowCount !== 1) {
    throw new WorkerInvariantError(`Expected one row when ${action}`);
  }
}

async function lockEvent(
  session: WorkerSession,
  id: number,
): Promise<EventRow | undefined> {
  const {
    rows: [event],
  } = await session.query<EventRow>(
    `
    SELECT id, event_id AS "eventId", payload, status, attempt_count AS "attemptCount",
      attempts_in_cycle AS "attemptsInCycle", max_attempts AS "maxAttempts",
      next_attempt_at <= statement_timestamp() AS due,
      EXISTS (SELECT 1 FROM processed_orders o WHERE o.event_id = e.event_id) AS "hasOrder"
    FROM webhook_events e WHERE id = $1 FOR UPDATE
  `,
    [id],
  );
  return event;
}

function expectUnfinished(event: EventRow): void {
  if (event.hasOrder) {
    throw new WorkerInvariantError(
      'An unfinished event already has a business row',
    );
  }
}

async function expectRunning(
  session: WorkerSession,
  event: EventRow,
): Promise<void> {
  expectUnfinished(event);
  if (event.attemptsInCycle < 1 || event.attemptCount < 1) {
    throw new WorkerInvariantError(
      'Processing event has no reserved attempt slot',
    );
  }
  const attempt = await session.query(
    `
    SELECT id FROM processing_attempts
    WHERE event_id = $1 AND attempt_number = $2 AND result = 'running' FOR UPDATE
  `,
    [event.eventId, event.attemptCount],
  );
  expectOne(attempt, 'locking the expected running attempt');
}

export function claimEvent(
  session: WorkerSession,
  id: number,
  workerId: string,
  shutdown: AbortSignal,
): Promise<ClaimedEvent | undefined> {
  return session.transaction(async () => {
    const event = await lockEvent(session, id);
    if (
      shutdown.aborted ||
      !event ||
      (event.status !== 'pending' && event.status !== 'retry_wait') ||
      !event.due ||
      event.attemptsInCycle >= event.maxAttempts
    )
      return;
    expectUnfinished(event);
    const attemptCount = event.attemptCount + 1;
    expectOne(
      await session.query(
        `
      UPDATE webhook_events SET status = 'processing', attempt_count = $2,
        attempts_in_cycle = attempts_in_cycle + 1, updated_at = statement_timestamp()
      WHERE id = $1 AND status IN ('pending', 'retry_wait')
        AND attempt_count = $3 AND attempts_in_cycle < max_attempts
        AND next_attempt_at <= statement_timestamp()
    `,
        [id, attemptCount, event.attemptCount],
      ),
      'claiming an event',
    );
    expectOne(
      await session.query(
        `
      INSERT INTO processing_attempts (event_id, attempt_number, worker_id, started_at, result)
      VALUES ($1, $2, $3, statement_timestamp(), 'running')
    `,
        [event.eventId, attemptCount, workerId],
      ),
      'creating an attempt',
    );
    return { id, eventId: event.eventId, payload: event.payload, attemptCount };
  });
}

async function finishAttempt(
  session: WorkerSession,
  event: EventRow,
  result: 'succeeded' | 'failed' | 'abandoned',
  error: string | null,
): Promise<void> {
  expectOne(
    await session.query(
      `
    UPDATE processing_attempts
    SET result = $3, finished_at = statement_timestamp(), error = $4
    WHERE event_id = $1 AND attempt_number = $2 AND result = 'running'
  `,
      [event.eventId, event.attemptCount, result, error],
    ),
    'finishing the expected attempt',
  );
}

async function deferOrFail(
  session: WorkerSession,
  event: EventRow,
  result: 'failed' | 'abandoned',
  error: string,
  retry: RetryPolicy,
): Promise<'retry_wait' | 'failed'> {
  const refund = result === 'abandoned';
  const status =
    refund || event.attemptsInCycle < event.maxAttempts
      ? 'retry_wait'
      : 'failed';
  const delay = backoffMs(event.attemptsInCycle, retry.base, retry.cap);
  await finishAttempt(session, event, result, error);
  expectOne(
    await session.query(
      `
    UPDATE webhook_events SET status = $3, attempts_in_cycle = attempts_in_cycle - $4,
      next_attempt_at = CASE WHEN $3::webhook_status = 'retry_wait'
        THEN statement_timestamp() + $5::integer * interval '1 millisecond'
        ELSE next_attempt_at END,
      last_error = $6, updated_at = statement_timestamp()
    WHERE id = $1 AND status = 'processing' AND attempt_count = $2
  `,
      [event.id, event.attemptCount, status, refund ? 1 : 0, delay, error],
    ),
    'persisting failure or abandonment',
  );
  return status;
}

export function finalizeEvent(
  session: WorkerSession,
  claimed: ClaimedEvent,
  outcome: ProcessingOutcome,
  retry: RetryPolicy,
): Promise<'completed' | 'retry_wait' | 'failed'> {
  return session.transaction(async () => {
    const event = await lockEvent(session, claimed.id);
    if (
      event?.status !== 'processing' ||
      event.attemptCount !== claimed.attemptCount ||
      event.eventId !== claimed.eventId
    ) {
      throw new WorkerInvariantError('Event changed before finalization');
    }
    await expectRunning(session, event);
    if ('error' in outcome) {
      return deferOrFail(session, event, 'failed', outcome.error, retry);
    }
    try {
      expectOne(
        await session.query(
          `
        INSERT INTO processed_orders (event_id, order_id, processed_at)
        VALUES ($1, $2, statement_timestamp())
      `,
          [event.eventId, outcome.orderId],
        ),
        'inserting the business row',
      );
    } catch (error: unknown) {
      if (error instanceof DatabaseError && error.code === '23505') {
        throw new WorkerInvariantError(
          'Business row conflicts with an unfinished event',
        );
      }
      throw error;
    }
    await finishAttempt(session, event, 'succeeded', null);
    expectOne(
      await session.query(
        `
      UPDATE webhook_events SET status = 'completed', completed_at = statement_timestamp(),
        updated_at = statement_timestamp(), last_error = NULL
      WHERE id = $1 AND status = 'processing' AND attempt_count = $2
    `,
        [event.id, event.attemptCount],
      ),
      'completing an event',
    );
    return 'completed';
  });
}

export function recoverEvent(
  session: WorkerSession,
  id: number,
  retry: RetryPolicy,
  shutdown: AbortSignal,
): Promise<Pick<EventRow, 'eventId' | 'attemptCount'> | undefined> {
  return session.transaction(async () => {
    const event = await lockEvent(session, id);
    if (shutdown.aborted || event?.status !== 'processing') return;
    await expectRunning(session, event);
    await deferOrFail(
      session,
      event,
      'abandoned',
      'Owning session lost before finalization',
      retry,
    );
    return { eventId: event.eventId, attemptCount: event.attemptCount };
  });
}
