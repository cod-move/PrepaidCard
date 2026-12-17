// Server-side translation for the user app. Messages are written in Simplified Chinese; the request's
// language (the Accept-Language header, which the user app sets to the chosen language) picks the
// zh-TW or en dictionary. Error messages are translated once, in the error handler, by matching the
// finished message against the dictionary keys ("{0}" stands for any text, itself translated when it
// is a key, e.g. "一次性卡"). Emails call tr() with the request's language from requestLang().
import { AsyncLocalStorage } from 'node:async_hooks';
import en from './en.ts';
import zhTW from './zh-TW.ts';

export type Lang = 'zh-CN' | 'zh-TW' | 'en';
const DICTS: Record<Exclude<Lang, 'zh-CN'>, Record<string, string>> = { 'zh-TW': zhTW, en };

/** The first supported language in an Accept-Language header (Chinese without a region → zh-CN). */
export function parseLang(header: string | undefined): Lang {
  for (const part of (header ?? '').split(',')) {
    const tag = part.split(';')[0]!.trim().toLowerCase();
    if (!tag) continue;
    if (tag.startsWith('zh')) return /tw|hk|mo|hant/.test(tag) ? 'zh-TW' : 'zh-CN';
    if (tag.startsWith('en')) return 'en';
  }
  return 'zh-CN';
}

const store = new AsyncLocalStorage<Lang>();
/** Runs fn with lang as the current request's language. */
export const withLang = <T>(lang: Lang, fn: () => T): T => store.run(lang, fn);
/** The current request's language (zh-CN outside a request). */
export const requestLang = (): Lang => store.getStore() ?? 'zh-CN';

const fill = (s: string, args: unknown[]) => s.replace(/\{(\d+)\}/g, (_m, i: string) => String(args[Number(i)] ?? ''));

/** Translates a dictionary key, filling {0}, {1}… with args. */
export function tr(key: string, args: unknown[] = [], lang: Lang = requestLang()): string {
  const text = lang === 'zh-CN' ? key : DICTS[lang][key] ?? key;
  return fill(text, args);
}

// Keys with placeholders, as anchored patterns, longest first so the most specific one wins.
const PATTERNS = Object.keys(en)
  .filter((k) => k.includes('{0}'))
  .sort((a, b) => b.length - a.length)
  .map((key) => {
    const source = key.split(/(\{\d+\})/).map((p) => (/^\{\d+\}$/.test(p) ? '([\\s\\S]+?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    const order = [...key.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
    return { key, re: new RegExp(`^${source}$`), order };
  });

/** Translates a finished message: a key, or a key with its placeholders filled in. Unknown text is kept. */
export function translateMessage(message: string, lang: Lang): string {
  if (lang === 'zh-CN' || !message) return message;
  const dict = DICTS[lang];
  if (dict[message] !== undefined) return dict[message]!;
  for (const p of PATTERNS) {
    const m = p.re.exec(message);
    if (!m) continue;
    const args: string[] = [];
    p.order.forEach((n, i) => { args[n] = translateMessage(m[i + 1]!, lang); });
    return fill(dict[p.key] ?? p.key, args);
  }
  return message;
}
