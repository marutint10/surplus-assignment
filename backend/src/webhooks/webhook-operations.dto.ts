import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { webhookStatus, type attemptResult } from '../database/schema';

type EventStatus = (typeof webhookStatus.enumValues)[number];
type AttemptResult = (typeof attemptResult.enumValues)[number];

const MAX_PG_INTEGER = 2_147_483_647;

function parseQueryInteger({ value }: { value: unknown }): unknown {
  return typeof value === 'string' && value.length > 0 && !/[^0-9]/.test(value)
    ? Number(value)
    : value;
}

export class ListWebhooksQuery {
  @Transform(parseQueryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;

  @Transform(parseQueryInteger)
  @IsInt()
  @Min(0)
  @Max(MAX_PG_INTEGER)
  offset = 0;

  @IsOptional()
  @IsIn(webhookStatus.enumValues)
  status?: EventStatus;
}

export class RetryWebhookBody {
  @IsInt()
  @Min(0)
  @Max(MAX_PG_INTEGER)
  expectedAttemptCount!: number;
}

export interface WebhookSummaryResponse {
  eventId: string;
  type: string;
  status: EventStatus;
  attemptCount: number;
  attemptsInCycle: number;
  maxAttempts: number;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastError: string | null;
}

export interface WebhookListResponse {
  events: WebhookSummaryResponse[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface WebhookAttemptResponse {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  error: string | null;
}

export interface ProcessedOrderResponse {
  eventId: string;
  orderId: string;
  processedAt: string;
}

export interface WebhookDetailResponse extends WebhookSummaryResponse {
  payload: Record<string, unknown>;
  attempts: WebhookAttemptResponse[];
  processedOrder: ProcessedOrderResponse | null;
}

export interface WebhookAcceptedResponse {
  eventId: string;
  accepted: true;
}
