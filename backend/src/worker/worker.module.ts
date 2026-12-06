import {
  Logger,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfigModule } from '../config/app-config.module';
import type { Environment } from '../config/environment';
import { DatabaseModule } from '../database/database.module';

@Module({
  imports: [AppConfigModule, DatabaseModule],
})
export class WorkerModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkerModule.name);
  private keepAlive?: NodeJS.Timeout;

  constructor(private readonly config: ConfigService<Environment, true>) {}

  onApplicationBootstrap(): void {
    const workerId = this.config.getOrThrow('WORKER_ID', { infer: true });
    // The standalone context has no HTTP listener or job loop yet.
    this.keepAlive = setInterval(() => {}, 60_000);
    this.logger.log(`Worker ${workerId} initialized`);
  }

  onModuleDestroy(): void {
    clearInterval(this.keepAlive);
  }
}
