import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import type { Environment } from '../config/environment';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;
  readonly db: ReturnType<typeof drizzle>;

  constructor(config: ConfigService<Environment, true>) {
    this.pool = new Pool({
      connectionString: config.getOrThrow('DATABASE_URL', { infer: true }),
      connectionTimeoutMillis: 2_000,
      query_timeout: 3_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    this.pool.on('error', (error) => {
      this.logger.error('Idle PostgreSQL connection failed', error.stack);
    });
    this.db = drizzle(this.pool);
  }

  checkout(): Promise<PoolClient> {
    return this.pool.connect();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
