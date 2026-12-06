import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { WebhookOperationsService } from './webhook-operations.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [DatabaseModule],
  controllers: [WebhooksController],
  providers: [WebhooksService, WebhookOperationsService],
})
export class WebhooksModule {}
