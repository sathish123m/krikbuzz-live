import type { LiveFixture } from '@krikbuzz/shared';
import type { ProviderFixtureInput } from './provider-sync.js';

export interface MappedProviderFixture {
  fixture: Omit<LiveFixture, 'commentary'>;
  providerFixture: Omit<ProviderFixtureInput, 'signature'>;
}

export interface LiveFixtureProvider {
  name: string;
  load(request: typeof fetch): Promise<MappedProviderFixture[]>;
}
