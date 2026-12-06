import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { defineConfig } from 'drizzle-kit';
import { validateEnvironment } from './src/config/environment';

if (existsSync('.env')) {
  loadEnvFile('.env');
}

const { DATABASE_URL } = validateEnvironment(process.env);

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/database/schema.ts',
  out: './drizzle',
  dbCredentials: { url: DATABASE_URL },
});
