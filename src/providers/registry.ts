import type { CardIssuingProvider } from './types.ts';

export class ProviderRegistry {
  private readonly providers = new Map<string, CardIssuingProvider>();
  private readonly defaultName: string;

  constructor(providers: CardIssuingProvider[], defaultName: string) {
    for (const p of providers) {
      if (this.providers.has(p.name)) throw new Error(`Duplicate provider: ${p.name}`);
      this.providers.set(p.name, p);
    }
    if (!this.providers.has(defaultName)) {
      throw new Error(`Default provider "${defaultName}" is not registered (have: ${this.names().join(', ') || 'none'})`);
    }
    this.defaultName = defaultName;
  }

  get(name: string): CardIssuingProvider {
    const p = this.providers.get(name);
    if (!p) throw new Error(`Unknown provider: ${name}`);
    return p;
  }

  has(name: string): boolean {
    return this.providers.has(name);
  }

  default(): CardIssuingProvider {
    return this.get(this.defaultName);
  }

  names(): string[] {
    return [...this.providers.keys()];
  }
}
