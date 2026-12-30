import type { LiveFixture } from '@krikbuzz/shared';
import type { ProviderBallInput, ProviderFixtureInput } from './provider-sync.js';

export interface MappedProviderFixture {
  fixture: Omit<LiveFixture, 'commentary'>;
  providerFixture: Omit<ProviderFixtureInput, 'signature'>;
}

export interface LiveFixtureProvider {
  name: string;
  load(request: typeof fetch): Promise<MappedProviderFixture[]>;
  loadDeliveries?(
    request: typeof fetch,
    fixtures: readonly MappedProviderFixture[],
  ): Promise<Map<string, ProviderBallInput[]>>;
}
