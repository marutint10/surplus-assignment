import { MIMEType } from 'node:util';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  RawBody,
} from '@nestjs/common';
import {
  ListWebhooksQuery,
  RetryWebhookBody,
  type WebhookAcceptedResponse,
  type WebhookListResponse,
} from './webhook-operations.dto';
import { WebhookOperationsService } from './webhook-operations.service';
import { WebhooksService } from './webhooks.service';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonblankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateEventId(eventId: unknown): string {
  if (!isNonblankString(eventId)) {
    throw new BadRequestException('eventId must be a nonblank string');
  }
  if (
    eventId.includes('\u0000') ||
    Buffer.from(eventId).toString() !== eventId
  ) {
    throw new BadRequestException('eventId cannot be stored in PostgreSQL');
  }
  return eventId;
}

@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly operations: WebhookOperationsService,
  ) {}

  @Get()
  list(@Query() query: ListWebhooksQuery): Promise<WebhookListResponse> {
    return this.operations.list(query);
  }

  @Get(':eventId')
  @Header('Content-Type', 'application/json; charset=utf-8')
  async detail(@Param('eventId') eventId: string): Promise<string> {
    const { payloadJson, ...metadata } = await this.operations.detail(
      validateEventId(eventId),
    );
    // PostgreSQL supplies a validated JSONB object. Splice it into the
    // serialized envelope to preserve precision and avoid recursive JS traversal.
    return `${JSON.stringify(metadata).slice(0, -1)},"payload":${payloadJson}}`;
  }

  @Post(':eventId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  retry(
    @Param('eventId') eventId: string,
    @Body() body: RetryWebhookBody,
  ): Promise<WebhookAcceptedResponse> {
    return this.operations.retry(
      validateEventId(eventId),
      body.expectedAttemptCount,
    );
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async accept(
    @Body() body: unknown,
    @RawBody() rawBody: Buffer | undefined,
    @Headers('content-type') contentType: string | undefined,
  ): Promise<WebhookAcceptedResponse> {
    if (!rawBody || !contentType || !isObject(body)) {
      throw new BadRequestException('eventId must be a nonblank string');
    }

    const eventId = validateEventId(body.eventId);
    const { type, data } = body;

    let json: string;
    try {
      const mediaType = new MIMEType(contentType);
      if (mediaType.essence !== 'application/json') {
        throw new BadRequestException('Request must contain application/json');
      }
      let charset = (mediaType.params.get('charset') ?? 'utf-8').toLowerCase();
      // For generic UTF-16, mirror JSON's BOM/initial ASCII byte order rather
      // than the WHATWG decoder's unconditional little-endian default.
      if (
        charset === 'utf-16' &&
        (rawBody[0] === 0 || (rawBody[0] === 0xfe && rawBody[1] === 0xff))
      ) {
        charset = 'utf-16be';
      }
      json = new TextDecoder(charset, { fatal: true }).decode(rawBody);
    } catch (error: unknown) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Request must contain decodable JSON');
    }

    // Validate the required fields without projecting away the original JSON.
    const validType =
      isNonblankString(type) && isObject(data) && isNonblankString(data.orderId)
        ? type
        : undefined;

    await this.webhooks.accept(eventId, json, validType);
    return { eventId, accepted: true };
  }
}
