import { Module } from '@nestjs/common';
import { AppConfigModule } from '../config/app-config.module';
import { DatabaseModule } from '../database/database.module';
import { WorkerService } from './worker.service';

@Module({
  imports: [AppConfigModule, DatabaseModule],
  providers: [WorkerService],
})
export class WorkerModule {}
