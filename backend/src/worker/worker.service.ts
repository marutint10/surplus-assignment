import { setTimeout as delay } from 'node:timers/promises';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseError } from 'pg';
import type { Environment } from '../config/environment';
import { DatabaseService } from '../database/database.service';
import { DueScan, RecoveryScan } from './candidate-scans';
import { processPayload } from './simulation';
import { WorkerSession } from './worker-session';
import {
  claimEvent,
  finalizeEvent,
  recoverEvent,
  WorkerInvariantError,
  type RetryPolicy,
} from './worker-transitions';

const SHUTDOWN_GRACE_MS = 6_000;

@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkerService.name);
  private readonly shutdown = new AbortController();
  private readonly workerId: string;
  private readonly pollMs: number;
  private readonly retry: RetryPolicy;
  private active?: WorkerSession;
  private loop?: Promise<void>;

  constructor(
    private readonly database: DatabaseService,
    config: ConfigService<Environment, true>,
  ) {
    this.workerId = config.getOrThrow('WORKER_ID', { infer: true });
    this.pollMs = config.getOrThrow('WORKER_POLL_MS', { infer: true });
    this.retry = {
      base: config.getOrThrow('RETRY_BASE_MS', { infer: true }),
      cap: config.getOrThrow('RETRY_MAX_MS', { infer: true }),
    };
  }

  onApplicationBootstrap(): void {
    this.logger.log(`Worker ${this.workerId} initialized`);
    this.loop = this.poll();
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    const deadline = setTimeout(
      () => this.active?.discard(),
      SHUTDOWN_GRACE_MS,
    );
    try {
      await this.loop;
    } finally {
      clearTimeout(deadline);
    }
  }

  private async poll(): Promise<void> {
    const due = new DueScan(this.database.db);
    const recovery = new RecoveryScan(this.database.db);
    const { signal } = this.shutdown;
    while (!signal.aborted) {
      const claimed = await this.turn(due, 'due');
      if (signal.aborted) return;
      const recovered = await this.turn(recovery, 'recovery');
      if (!claimed && !recovered) {
        try {
          await delay(this.pollMs, undefined, { signal });
        } catch (error: unknown) {
          if (!signal.aborted) throw error;
        }
      }
    }
  }

  private async turn<Key extends { id: number }>(
    scan: { batch(): Promise<Key[]>; advance(candidate: Key): void },
    kind: 'due' | 'recovery',
  ): Promise<boolean> {
    let id: number | undefined;
    try {
      for (const candidate of await scan.batch()) {
        if (this.shutdown.signal.aborted) return false;
        id = candidate.id;
        scan.advance(candidate);
        if (await this.handleCandidate(id, kind)) return true;
      }
    } catch (error: unknown) {
      if (!this.shutdown.signal.aborted) {
        const reason =
          error instanceof WorkerInvariantError
            ? error.message
            : error instanceof DatabaseError
              ? `PostgreSQL error ${error.code}`
              : error instanceof Error
                ? error.name
                : 'Unknown error';
        this.logger.error({
          workerId: this.workerId,
          candidateId: id,
          scan: kind,
          reason,
        });
      }
    }
    return false;
  }

  private async handleCandidate(
    id: number,
    kind: 'due' | 'recovery',
  ): Promise<boolean> {
    const session = new WorkerSession(await this.database.checkout());
    this.active = session;
    const shutdown = this.shutdown.signal;
    try {
      if (shutdown.aborted || !(await session.tryLock(id)) || shutdown.aborted)
        return false;

      if (kind === 'recovery') {
        const recovered = await recoverEvent(session, id, this.retry, shutdown);
        if (!recovered) return false;
        this.logger.log({
          workerId: this.workerId,
          eventId: recovered.eventId,
          attemptNumber: recovered.attemptCount,
          transition: 'abandoned',
        });
        return true;
      }

      const claimed = await claimEvent(session, id, this.workerId, shutdown);
      if (!claimed || shutdown.aborted) return false;
      const context = {
        workerId: this.workerId,
        eventId: claimed.eventId,
        attemptNumber: claimed.attemptCount,
      };
      this.logger.log({ ...context, transition: 'processing' });
      const startedAt = performance.now();
      const signal = AbortSignal.any([shutdown, session.signal]);
      const outcome = await processPayload(
        claimed.payload,
        claimed.attemptCount,
        signal,
      );
      signal.throwIfAborted();
      const transition = await finalizeEvent(
        session,
        claimed,
        outcome,
        this.retry,
      );
      this.logger.log({
        ...context,
        transition,
        durationMs: Math.round(performance.now() - startedAt),
        error: 'error' in outcome ? outcome.error : undefined,
      });
      return true;
    } finally {
      try {
        await session.close();
      } finally {
        this.active = undefined;
      }
    }
  }
}
