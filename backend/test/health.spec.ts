import { type INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseService } from '../src/database/database.service';
import { HealthController } from '../src/health/health.controller';

const execute = jest.fn<Promise<unknown>, []>();

@Module({
  controllers: [HealthController],
  providers: [{ provide: DatabaseService, useValue: { db: { execute } } }],
})
class HealthTestModule {}

describe('GET /health', () => {
  let app: INestApplication;
  let endpoint: string;

  beforeAll(async () => {
    app = await NestFactory.create(HealthTestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    endpoint = `${await app.getUrl()}/health`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    execute.mockReset();
  });

  it('returns 200 after a successful database round trip', async () => {
    execute.mockResolvedValue({ rows: [{ '?column?': 1 }] });

    const response = await fetch(endpoint);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'ok' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('returns 503 without exposing the database error', async () => {
    execute.mockRejectedValue(new Error('database connection details'));

    const response = await fetch(endpoint);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      statusCode: 503,
      message: 'PostgreSQL unavailable',
      error: 'Service Unavailable',
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
