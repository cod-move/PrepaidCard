// Cache busting for the web app. The HTML pages are served with `no-cache` and point at
// /v/<hash>/assets/app.js, where <hash> is a digest of every front-end file. Relative module imports
// (./lib.js, ../assets/lib.js) resolve under the same /v/<hash>/ prefix, so after a release every
// script gets a new URL and stale copies in browsers or reverse proxies (e.g. a panel's `expires 12h`)
// are simply never asked for again. Versioned files are immutable and cached for a year.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

/** Folders under public/ whose files are served versioned. */
const VERSIONED_DIRS = ['assets', 'admin'];
/** HTML pages served with versioned asset URLs: route → file under public/. */
const PAGES: Record<string, string> = { '/': 'index.html', '/admin/': 'admin/index.html' };

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)]));
}

export class AssetVersion {
  private readonly root: string;
  private cached: { stamp: string; version: string } | undefined;

  constructor(publicDir: string) {
    this.root = publicDir;
  }

  private files(): string[] {
    return VERSIONED_DIRS.flatMap((d) => listFiles(join(this.root, d))).sort();
  }

  /** Content digest of the front-end files; recomputed only when a file's size or mtime changes. */
  get current(): string {
    const files = this.files();
    const stamp = files.map((f) => { const s = statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; }).join('|');
    if (this.cached?.stamp !== stamp) {
      const h = createHash('sha256');
      for (const f of files) h.update(relative(this.root, f)).update('\0').update(readFileSync(f)).update('\0');
      this.cached = { stamp, version: h.digest('hex').slice(0, 12) };
    }
    return this.cached.version;
  }

  /** The page with its /assets/ and /admin/*.js references moved under /v/<version>/, and the site's name and icon. */
  page(file: string, brand?: SiteBrand): string {
    const v = this.current;
    let html = readFileSync(join(this.root, file), 'utf8');
    if (brand) {
      const name = escapeHtml(brand.name);
      const icon = escapeHtml(brand.iconUrl);
      html = html
        .replace(/<title>[^<]*?(\s·\s[^<]*)?<\/title>/, (_m, rest: string | undefined) => `<title>${name}${rest ?? ''}</title>`)
        .replace(/<link rel="icon" href="[^"]*" type="[^"]*">/, `<link rel="icon" href="${icon}">`)
        .replace('</title>', `</title>\n  <meta name="site-name" content="${name}">\n  <meta name="site-icon" content="${brand.custom ? icon : ''}">`);
    }
    return html.replace(/(href|src)="\/(assets|admin)\/([^"]+)"/g, `$1="/v/${v}/$2/$3"`);
  }

  /** Absolute path of a versioned file, or undefined if it is not one we serve that way. */
  resolve(path: string): string | undefined {
    const [dir] = path.split('/');
    if (!dir || !VERSIONED_DIRS.includes(dir) || path.endsWith('.html')) return undefined;
    const full = join(this.root, path);
    if (!full.startsWith(join(this.root, dir) + sep)) return undefined;
    try {
      return statSync(full).isFile() ? full : undefined;
    } catch {
      return undefined;
    }
  }
}

export interface SiteBrand {
  name: string;
  iconUrl: string;
  /** An uploaded icon (shown as the logo too); false = the built-in one. */
  custom: boolean;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Registers the HTML pages and /v/:version/* (call before @fastify/static, which serves everything else). */
export function registerVersionedAssets(app: FastifyInstance, publicDir: string, brand?: () => SiteBrand): void {
  const assets = new AssetVersion(publicDir);
  for (const [route, file] of Object.entries(PAGES)) {
    app.get(route, async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(assets.page(file, brand?.())));
  }
  app.get('/index.html', async (_req, reply) => reply.redirect('/'));
  app.get('/admin', async (_req, reply) => reply.redirect('/admin/'));
  app.get('/admin/index.html', async (_req, reply) => reply.redirect('/admin/'));
  app.get('/v/:version/*', async (req, reply) => {
    const { version, '*': rest } = req.params as { version: string; '*': string };
    const file = assets.resolve(rest);
    if (!file) return reply.status(404).send({ error: { code: 'not_found', message: 'Not found' } });
    // An old version's URL gets the current file, uncached, so a page loaded just before a release still works.
    reply.header('Cache-Control', version === assets.current ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.sendFile(relative(publicDir, file).split(sep).join('/'));
  });
}
