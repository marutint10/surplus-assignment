import {
  DatabaseError,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

export const EVENT_LOCK_NAMESPACE = 73101;

export class WorkerSession {
  private readonly cancellation = new AbortController();
  private closed = false;
  private lockedId?: number;
  private inTransaction = false;

  constructor(private readonly client: PoolClient) {
    this.client.on('error', this.connectionLost);
    this.client.on('end', this.connectionLost);
  }

  get signal(): AbortSignal {
    return this.cancellation.signal;
  }

  private readonly connectionLost = () => this.discard();

  async query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>> {
    this.signal.throwIfAborted();
    if (this.closed) throw new Error('Worker session is closed');
    try {
      const result = await this.client.query<Row>(
        text,
        values ? [...values] : undefined,
      );
      this.signal.throwIfAborted();
      return result;
    } catch (error: unknown) {
      // A server-side statement error allows rollback. A client timeout or lost
      // connection cannot tell us whether the command ran.
      if (
        !(error instanceof DatabaseError) ||
        error.severity === 'FATAL' ||
        error.severity === 'PANIC' ||
        error.code?.startsWith('08')
      ) {
        this.discard();
      }
      throw error;
    }
  }

  async tryLock(eventId: number): Promise<boolean> {
    if (this.lockedId !== undefined)
      throw new Error('Worker session already owns an event');
    try {
      const {
        rows: [row],
      } = await this.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired',
        [EVENT_LOCK_NAMESPACE, eventId],
      );
      if (row?.acquired === true) {
        this.lockedId = eventId;
        return true;
      }
      if (row?.acquired === false) return false;
      throw new Error('Advisory lock acquisition was not confirmed');
    } catch (error: unknown) {
      this.discard();
      throw error;
    }
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.lockedId === undefined || this.inTransaction) {
      throw new Error('Expected an owning session outside a transaction');
    }
    await this.control('BEGIN');
    this.inTransaction = true;
    await this.query("SET LOCAL statement_timeout = '2500ms'");
    const result = await work();
    await this.control('COMMIT');
    this.inTransaction = false;
    return result;
  }

  private async control(
    command: 'BEGIN' | 'COMMIT' | 'ROLLBACK',
  ): Promise<void> {
    try {
      if ((await this.query(command)).command !== command) {
        throw new Error(`${command} was not confirmed`);
      }
    } catch (error: unknown) {
      this.discard();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      if (this.inTransaction) await this.control('ROLLBACK');
      if (this.lockedId !== undefined) {
        const {
          rows: [row],
        } = await this.query<{ released: boolean }>(
          'SELECT pg_advisory_unlock($1::integer, $2::integer) AS released',
          [EVENT_LOCK_NAMESPACE, this.lockedId],
        );
        if (row?.released !== true)
          throw new Error('Advisory unlock was not confirmed');
      }
      this.release(false);
    } catch (error: unknown) {
      this.discard();
      throw error;
    }
  }

  discard(): void {
    this.release(true);
  }

  private release(destroy: boolean): void {
    if (this.closed) return;
    this.closed = true;
    if (destroy) this.cancellation.abort();
    this.client.release(destroy);
    this.client.removeListener('error', this.connectionLost);
    this.client.removeListener('end', this.connectionLost);
  }
}
