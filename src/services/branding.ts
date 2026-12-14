// Site name and icon set in the admin console. The name is used in page titles, the app's header,
// email subjects, the authenticator label and payment descriptions; the icon is the favicon and logo.

import { createHash } from 'node:crypto';
import { AppError } from '../errors.ts';
import type { SettingsService } from './settings.ts';

/** Largest icon accepted, in bytes. */
export const MAX_ICON_BYTES = 256 * 1024;

/** Icon formats browsers show as a favicon, recognised by their first bytes (never by the upload's claim). */
export function sniffIcon(data: Buffer): string | undefined {
  const starts = (...b: number[]) => b.every((x, i) => data[i] === x);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (starts(0x00, 0x00, 0x01, 0x00)) return 'image/x-icon';
  const head = data.subarray(0, 1024).toString('utf8').replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return undefined;
}

export interface SiteIcon {
  mime: string;
  data: Buffer;
  /** Changes with every new icon; part of the icon URL so browsers fetch the new one. */
  version: string;
}

export class BrandingService {
  private readonly settings: SettingsService;
  private readonly defaultName: string;
  private iconCache: { key: string; icon: SiteIcon } | undefined;

  constructor(settings: SettingsService, defaultName: string) {
    this.settings = settings;
    this.defaultName = defaultName;
  }

  /** The admin's site name, else APP_NAME from the environment. */
  name(): string {
    return this.settings.get('branding').siteName || this.defaultName;
  }

  icon(): SiteIcon | undefined {
    const b = this.settings.get('branding');
    if (!b.iconData) return undefined;
    const key = `${b.iconUpdatedAt}:${b.iconData.length}`;
    if (this.iconCache?.key !== key) {
      const data = Buffer.from(b.iconData, 'base64');
      this.iconCache = { key, icon: { mime: b.iconMime, data, version: createHash('sha256').update(data).digest('hex').slice(0, 12) } };
    }
    return this.iconCache.icon;
  }

  /** Favicon / logo URL: the uploaded icon, else the built-in one. */
  iconUrl(): string {
    const icon = this.icon();
    return icon ? `/site-icon?v=${icon.version}` : '/assets/favicon.svg';
  }

  view() {
    const b = this.settings.get('branding');
    return {
      siteName: b.siteName,
      defaultName: this.defaultName,
      name: this.name(),
      hasIcon: Boolean(b.iconData),
      iconMime: b.iconMime || null,
      iconSize: b.iconData ? Buffer.from(b.iconData, 'base64').length : 0,
      iconUrl: this.iconUrl(),
      updatedAt: this.settings.updatedAt('branding'),
    };
  }

  /**
   * siteName '' = use APP_NAME. icon: base64 to replace, null to remove, undefined to keep.
   * Returns what changed, for the audit log.
   */
  async save(input: { siteName: string; icon?: string | null }, by: string): Promise<{ siteName: string; icon: 'kept' | 'removed' | { mime: string; bytes: number } }> {
    const cur = this.settings.get('branding');
    let iconMime = cur.iconMime;
    let iconData = cur.iconData;
    let iconUpdatedAt = cur.iconUpdatedAt;
    let icon: 'kept' | 'removed' | { mime: string; bytes: number } = 'kept';
    if (input.icon === null) {
      iconMime = '';
      iconData = '';
      iconUpdatedAt = '';
      icon = 'removed';
    } else if (input.icon !== undefined) {
      const data = Buffer.from(input.icon, 'base64');
      if (!data.length) throw new AppError(400, 'invalid_icon', '图标文件是空的');
      if (data.length > MAX_ICON_BYTES) throw new AppError(400, 'icon_too_large', `图标不能超过 ${MAX_ICON_BYTES / 1024} KB`);
      const mime = sniffIcon(data);
      if (!mime) throw new AppError(400, 'invalid_icon', '图标只支持 PNG、JPG、GIF、WebP、ICO 或 SVG');
      iconMime = mime;
      iconData = data.toString('base64');
      iconUpdatedAt = new Date().toISOString();
      icon = { mime, bytes: data.length };
    }
    await this.settings.set('branding', { siteName: input.siteName, iconMime, iconData, iconUpdatedAt }, by);
    return { siteName: input.siteName, icon };
  }
}
