import { Logger } from '@nestjs/common';
import { validateEnvironment } from './config/environment';
import { migrateDatabase } from './database/migrations';

async function run(): Promise<void> {
  const { DATABASE_URL } = validateEnvironment(process.env);
  await migrateDatabase(DATABASE_URL);
  Logger.log('Database migrations applied', 'Migrations');
}

run().catch((error: unknown) => {
  Logger.error(error, 'Migrations');
  process.exitCode = 1;
});
