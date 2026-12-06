import { MIMEType } from 'node:util';
import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  RawBody,
} from '@nestjs/common';
import { WebhooksService } from './webhooks.service';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonblankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async accept(
    @Body() body: unknown,
    @RawBody() rawBody: Buffer | undefined,
    @Headers('content-type') contentType: string | undefined,
  ): Promise<{ eventId: string; accepted: true }> {
    if (
      !rawBody ||
      !contentType ||
      !isObject(body) ||
      !isNonblankString(body.eventId)
    ) {
      throw new BadRequestException('eventId must be a nonblank string');
    }

    const { eventId, type, data } = body;
    if (
      eventId.includes('\u0000') ||
      Buffer.from(eventId).toString() !== eventId
    ) {
      throw new BadRequestException('eventId cannot be stored in PostgreSQL');
    }

    let json: string;
    try {
      const mediaType = new MIMEType(contentType);
      if (mediaType.essence !== 'application/json') {
        throw new BadRequestException('Request must contain application/json');
      }
      const charset = mediaType.params.get('charset') ?? 'utf-8';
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
