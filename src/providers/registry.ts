import type { CardIssuingProvider } from './types.ts';

/**
 * Live set of issuing channels. Channels can be added, replaced (config change) and disabled at
 * runtime from the admin console. A disabled channel keeps serving what already exists on it
 * (webhooks, card management, authorizations) but takes no new cardholders or cards.
 */
export class ProviderRegistry {
  private readonly providers = new Map<string, CardIssuingProvider>();
  private readonly disabled = new Set<string>();
  /** Channels where the admin turned single-use cards off. */
  private readonly noSingleUse = new Set<string>();
  private defaultName: string;

  constructor(providers: CardIssuingProvider[], defaultName: string) {
    for (const p of providers) {
      if (this.providers.has(p.name)) throw new Error(`Duplicate provider: ${p.name}`);
      this.providers.set(p.name, p);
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

  /** Default channel for new cardholders and for cards without a product. */
  default(): CardIssuingProvider {
    if (!this.providers.has(this.defaultName)) {
      throw new Error(`Default provider "${this.defaultName}" is not registered (have: ${this.names().join(', ') || 'none'})`);
    }
    return this.get(this.defaultName);
  }

  defaultNameOf(): string {
    return this.defaultName;
  }

  setDefault(name: string): void {
    this.get(name);
    this.defaultName = name;
  }

  /** Add or replace a channel (e.g. after its credentials changed). */
  set(provider: CardIssuingProvider): void {
    this.providers.set(provider.name, provider);
  }

  remove(name: string): void {
    if (name === this.defaultName) throw new Error('Cannot remove the default provider');
    this.providers.delete(name);
    this.disabled.delete(name);
    this.noSingleUse.delete(name);
  }

  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(name);
    else this.disabled.add(name);
  }

  /** Registered and enabled: may take new cardholders and cards. */
  issuable(name: string): boolean {
    return this.providers.has(name) && !this.disabled.has(name);
  }

  setSingleUse(name: string, allowed: boolean): void {
    if (allowed) this.noSingleUse.delete(name);
    else this.noSingleUse.add(name);
  }

  /** The channel can issue single-use cards and the admin has not turned them off. */
  singleUse(name: string): boolean {
    return this.providers.has(name) && this.get(name).supportsSingleUse === true && !this.noSingleUse.has(name);
  }

  all(): CardIssuingProvider[] {
    return [...this.providers.values()];
  }

  names(): string[] {
    return [...this.providers.keys()];
  }
}
