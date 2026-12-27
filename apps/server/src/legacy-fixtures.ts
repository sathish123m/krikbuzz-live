import { env } from './env.js';

export const LEGACY_FIXTURE_ID = 'demo';
export const LEGACY_ACCOUNT_DOMAIN = '@demo.krikbuzz';

export function isTestEnvironment(): boolean {
  return env.NODE_ENV === 'test';
}

export function isHiddenFixtureId(matchId: string): boolean {
  return !isTestEnvironment() && matchId === LEGACY_FIXTURE_ID;
}

export function isDisabledAccountEmail(email: string): boolean {
  return !isTestEnvironment() && email.trim().toLowerCase().endsWith(LEGACY_ACCOUNT_DOMAIN);
}
