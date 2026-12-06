import { sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.service';

const BATCH_SIZE = 32;

type DueKey = {
  id: number;
  due: string;
};

type DueBounds = DueKey & {
  cutoff: string;
};

// Preserve PostgreSQL's microsecond precision for both sides of the keyset.
export class DueScan {
  private upper?: DueBounds;
  private cursor?: DueKey;

  constructor(private readonly db: DatabaseService['db']) {}

  async batch(): Promise<DueKey[]> {
    if (!this.upper) {
      const {
        rows: [upper],
      } = await this.db.execute<DueBounds>(sql`
        SELECT id, next_attempt_at::text AS due, statement_timestamp()::text AS cutoff
        FROM webhook_events
        WHERE status IN ('pending', 'retry_wait')
          AND next_attempt_at <= statement_timestamp()
          AND attempts_in_cycle < max_attempts
        ORDER BY next_attempt_at DESC, id DESC LIMIT 1
      `);
      if (!upper) return [];
      this.upper = upper;
    }

    const { cutoff, due, id } = this.upper;
    const lower = this.cursor
      ? sql`AND (next_attempt_at, id) > (${this.cursor.due}::timestamptz, ${this.cursor.id})`
      : sql``;
    const { rows } = await this.db.execute<DueKey>(sql`
      SELECT id, next_attempt_at::text AS due
      FROM webhook_events
      WHERE status IN ('pending', 'retry_wait')
        AND next_attempt_at <= ${cutoff}::timestamptz
        AND attempts_in_cycle < max_attempts
        AND (next_attempt_at, id) <= (${due}::timestamptz, ${id})
        ${lower}
      ORDER BY next_attempt_at, id LIMIT ${BATCH_SIZE}
    `);
    if (rows.length === 0) {
      this.upper = undefined;
      this.cursor = undefined;
    }
    return rows;
  }

  advance(candidate: DueKey): void {
    this.cursor = candidate;
  }
}

export class RecoveryScan {
  private upper?: number;
  private cursor = 0;

  constructor(private readonly db: DatabaseService['db']) {}

  async batch(): Promise<{ id: number }[]> {
    if (this.upper === undefined) {
      const {
        rows: [upper],
      } = await this.db.execute<{ id: number }>(sql`
        SELECT id FROM webhook_events WHERE status = 'processing' ORDER BY id DESC LIMIT 1
      `);
      if (!upper) return [];
      this.upper = upper.id;
    }
    const { rows } = await this.db.execute<{ id: number }>(sql`
      SELECT id FROM webhook_events
      WHERE status = 'processing' AND id > ${this.cursor} AND id <= ${this.upper}
      ORDER BY id LIMIT ${BATCH_SIZE}
    `);
    if (rows.length === 0) {
      this.upper = undefined;
      this.cursor = 0;
    }
    return rows;
  }

  advance(candidate: { id: number }): void {
    this.cursor = candidate.id;
  }
}
