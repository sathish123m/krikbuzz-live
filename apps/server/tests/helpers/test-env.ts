import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const testEnvPath = fileURLToPath(new URL('../../../../.env.test', import.meta.url));

export function loadTestEnv(): void {
  dotenv.config({
    path: testEnvPath,
    override: false,
    quiet: true,
  });
}

export function assertTestEnvironment(): string {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Refusing to use the test database: NODE_ENV must be "test".');
  }

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error('Refusing to use the test database: DATABASE_URL is not set.');
  }

  let databaseName: string;

  try {
    const url = new URL(databaseUrl);
    databaseName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    throw new Error('Refusing to use the test database: DATABASE_URL is not a valid URL.');
  }

  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to use the test database: database name must end with "_test" (got "${
        databaseName || '(empty)'
      }").`,
    );
  }

  return databaseUrl;
}
