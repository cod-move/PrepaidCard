// Small UI toolkit: auto-escaping templates, API client, money helpers, toasts, dialogs, icons.

// ---------- auto-escaping templates ----------
class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
/** Marks trusted markup (icons, nested html``) so it is not escaped. */
export const raw = (s) => new Safe(String(s));
function renderValue(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) return v.map(renderValue).join('');
  return esc(v);
}
/** Tagged template: every interpolation is HTML-escaped unless it is html``/raw(). */
export function html(strings, ...values) {
  let out = '';
  strings.forEach((str, i) => {
    out += str;
    if (i < values.length) out += renderValue(values[i]);
  });
  return new Safe(out);
}

// ---------- language ----------
// Simplified Chinese is the source language: the text in the code is the key, and the zh-TW and en
// dictionaries (./i18n/<lang>.js) map it to their translation. A missing entry shows the source text.
// The admin console stays in Simplified Chinese.
export const LANGS = [['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English']];
function pickLang() {
  if (location.pathname.startsWith('/admin')) return 'zh-CN';
  try {
    const saved = localStorage.getItem('lang');
    if (LANGS.some(([code]) => code === saved)) return saved;
  } catch { /* storage blocked */ }
  for (const l of navigator.languages ?? [navigator.language]) {
    const x = String(l).toLowerCase();
    if (x.startsWith('zh')) return /tw|hk|mo|hant/.test(x) ? 'zh-TW' : 'zh-CN';
    if (x.startsWith('en')) return 'en';
  }
  return 'en';
}
export const lang = pickLang();
const dict = lang === 'zh-CN' ? {} : (await import(`./i18n/${lang}.js`)).default;
document.documentElement.lang = lang;
/** Switches the language; the page reloads so that every text, including module-level ones, follows. */
export function setLang(code) {
  try { localStorage.setItem('lang', code); } catch { /* storage blocked */ }
  location.reload();
}
const fill = (s, args, fmt) => (args.length ? s.replace(/\{(\d+)\}/g, (_m, i) => fmt(args[i])) : s);
/** Translated plain text; {0}, {1}… take the arguments. */
export const $t = (key, ...args) => fill(dict[key] ?? key, args, (v) => (v === null || v === undefined ? '' : String(v)));
/** Translated text inside html``: the arguments are escaped like any interpolation (html``/raw() kept). */
export const $h = (key, ...args) => {
  const tr = dict[key];
  const text = tr === undefined ? key : tr.replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return new Safe(fill(text, args, renderValue));
};

export const $ = (sel, root = document) => root.querySelector(sel);

// Site name and icon, written into the page by the server (admin console → 系统设置 → 站点).
const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
export const site = { name: meta('site-name') || 'VCard', icon: meta('site-icon') };

/** The header brand: the uploaded icon (else the given built-in one) and the site name; a link when href is given. */
export const brandHtml = (fallbackIcon, suffix = '', href = '') => {
  const inner = html`${site.icon
    ? html`<span class="brand-logo custom"><img src="${site.icon}" alt=""></span>`
    : html`<span class="brand-logo">${raw(fallbackIcon)}</span>`}<span class="brand-name">${site.name}${suffix}</span>`;
  return href ? html`<a class="brand" href="${href}">${inner}</a>` : html`<div class="brand">${inner}</div>`;
};
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------- API ----------
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FRIENDLY = {
  email_taken: $t("该邮箱已注册"),
  insufficient_funds: $t("钱包余额不足"),
  cardholder_not_ready: $t("发卡机构正在审核持卡人信息，通常需要 1–3 个工作日，通过后即可开卡"),
  cardholder_exists: $t("已提交过身份认证"),
  card_terminal: $t("卡片已注销"),
  card_not_issued: $t("卡片尚未开通"),
  upstream_pending: $t("发卡渠道响应超时，请稍后重试"),
  upstream_unavailable: $t("发卡渠道暂时不可用，请稍后重试"),
  not_found: $t("内容不存在或已被删除"),
  email_not_verified: $t("请先验证邮箱"),
  invalid_code: $t("验证码错误"),
  code_expired: $t("验证码已过期，请重新获取"),
  code_locked: $t("错误次数过多，请重新获取验证码"),
  rate_limited: $t("操作过于频繁，请稍后再试"),
  account_disabled: $t("账户已被停用，请联系客服"),
  forbidden: $t("没有权限"),
};

/** Web app API (/app/api). */
export const api = (method, path, body) => request('/app/api', method, path, body);
/** Admin console API (/admin/api). */
export const adminApi = (method, path, body) => request('/admin/api', method, path, body);

async function request(base, method, path, body) {
  const init = { method, credentials: 'same-origin', headers: { Accept: 'application/json', 'Accept-Language': lang } };
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(`${base}${path}`, init);
  } catch {
    throw new ApiError(0, 'network', $t("网络连接失败，请检查网络"));
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error?.code ?? 'error';
    if (res.status === 401 && code === 'unauthenticated') window.dispatchEvent(new CustomEvent('auth:required'));
    throw new ApiError(res.status, code, FRIENDLY[code] ?? data?.error?.message ?? $t("请求失败 ({0})", res.status));
  }
  return data;
}

// ---------- hash routing with query (#/reset-password?token=…) ----------
export function hashRoute() {
  const h = location.hash.replace(/^#/, '') || '/';
  const i = h.indexOf('?');
  return { path: i < 0 ? h : h.slice(0, i), query: new URLSearchParams(i < 0 ? '' : h.slice(i + 1)) };
}

// ---------- money (all amounts are integer minor units) ----------
const digitsCache = new Map();
export function fractionDigits(currency) {
  if (!digitsCache.has(currency)) {
    digitsCache.set(currency, new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits);
  }
  return digitsCache.get(currency);
}
export function money(minor, currency, opts = {}) {
  const d = fractionDigits(currency);
  return new Intl.NumberFormat(lang, { style: 'currency', currency, currencyDisplay: opts.code ? 'code' : 'narrowSymbol', minimumFractionDigits: d, maximumFractionDigits: d })
    .format(minor / 10 ** d);
}
/** "12.34" → 1234; returns NaN when invalid or has too many decimals. */
export function toMinor(input, currency) {
  const s = String(input ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const d = fractionDigits(currency);
  const [int, frac = ''] = s.split('.');
  if (frac.length > d) return NaN;
  return Number(int) * 10 ** d + Number((frac + '0'.repeat(d)).slice(0, d) || 0);
}
export const CURRENCIES = ['USD', 'EUR', 'GBP', 'HKD', 'SGD', 'AUD'];

// ---------- dates ----------
export function fmtDate(iso, withTime = true) {
  const d = new Date(iso);
  return d.toLocaleString(lang, withTime ? { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { year: 'numeric', month: 'long', day: 'numeric' });
}
export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(d, today)) return $t("今天");
  if (same(d, y)) return $t("昨天");
  return d.toLocaleDateString(lang, { month: 'long', day: 'numeric', weekday: 'short' });
}

// ---------- toasts ----------
export function toast(message, type = 'info', ms = 3000) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  host.append(el);
  setTimeout(() => el.remove(), ms);
}

// ---------- dialogs ----------
/**
 * Opens a <dialog> sheet. `body` is html``; `onSubmit(form, dialog)` runs on submit and closes the
 * dialog when it resolves without throwing. Returns the dialog element.
 */
export function openSheet({ title, body, submitLabel, danger = false, onSubmit, onOpen }) {
  const dlg = document.createElement('dialog');
  dlg.className = 'sheet';
  dlg.innerHTML = String(html`
    <form method="dialog" novalidate>
      <div class="grabber"></div>
      <div class="sheet-head"><h2>${title}</h2>
        <button type="button" class="btn ghost icon" data-close aria-label="${$t("关闭")}">${raw(icons.x)}</button></div>
      <div class="sheet-body">${body}<p class="form-error" data-error></p></div>
      ${onSubmit ? html`<div class="sheet-foot">
        <button type="button" class="btn" data-close>${$h("取消")}</button>
        <button type="submit" class="btn ${danger ? 'danger solid' : 'primary'}">${submitLabel ?? $t("确定")}</button>
      </div>` : ''}
    </form>`);
  document.body.append(dlg);
  const form = dlg.querySelector('form');
  const err = dlg.querySelector('[data-error]');
  const close = () => dlg.close();
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('[data-close]')) close();
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!onSubmit) return close();
    const btn = form.querySelector('[type=submit]');
    err.textContent = '';
    btn.classList.add('loading');
    try {
      await onSubmit(form, dlg);
      close();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.classList.remove('loading');
    }
  });
  dlg.showModal();
  onOpen?.(dlg);
  return dlg;
}

export function confirmSheet({ title, message, confirmLabel = $t("确定"), danger = false }) {
  return new Promise((resolve) => {
    let ok = false;
    const dlg = openSheet({ title, body: html`<p class="muted">${message}</p>`, submitLabel: confirmLabel, danger, onSubmit: async () => { ok = true; } });
    dlg.addEventListener('close', () => resolve(ok));
  });
}

// ---------- step-up (second factor before sensitive actions) ----------
/**
 * Asks for an email code or authenticator code and elevates the session for 5 minutes.
 * Resolves true when verified, false when the user cancels.
 */
const STEP_UP_LABEL = { totp: $t("身份验证器"), security_password: $t("二次密码"), email: $t("邮箱验证码") };

/**
 * Step-up dialog. Uses the method the server picked (authenticator, then second password, then an email
 * code) and lets the user switch to any other method they have. On the email code it suggests setting up
 * one of the faster methods.
 */
export async function stepUp(reason = $t("为保障账户安全，请完成二次验证"), preferred) {
  const start = await api('POST', '/step-up/start', preferred ? { method: preferred } : {});
  if (start.method === 'password') return passwordStepUp(reason, start.reason);
  const others = (start.methods ?? []).filter((m) => m !== start.method);
  return new Promise((resolve) => {
    let ok = false;
    let next = null;
    const kind = start.method;
    const codeField = html`<label class="field"><span>${$h("验证码")}</span>
      <input class="input otp" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="••••••" autofocus></label>`;
    const fields = {
      totp: html`<p class="muted small">${$h("请输入身份验证器 App 中显示的 6 位动态码。")}</p>${codeField}`,
      security_password: html`<label class="field"><span>${$h("二次密码")}</span><input class="input" type="password" name="securityPassword" autocomplete="off" autofocus></label>`,
      email: html`<p class="muted small">${$h("验证码已发送至")} <b>${start.destination}</b>${$h("，10 分钟内有效。")}</p>${codeField}
        <div class="row between small"><span class="muted">${$h("没收到？")}</span><button type="button" class="btn ghost sm" data-resend>${$h("重新发送")}</button></div>
        ${devMail() ? html`<button type="button" class="btn ghost sm" data-outbox>${raw(icons.mail)}${$h("查看本地邮件（演示）")}</button>` : ''}
        ${others.length ? '' : html`<div class="banner info small">${raw(icons.key)}<div class="grow">${$h("每次都要等邮件？在 {0} 开启{1}或设置{2}，以后验证时直接输入，不用再收邮件。", html`<a href="/#/profile" data-setup>${$h("我的 → 安全")}</a>`, html`<b>${$h("身份验证器")}</b>`, html`<b>${$h("二次密码")}</b>`)}</div></div>`}`,
    };
    const dlg = openSheet({
      title: $t("安全验证"),
      submitLabel: $t("验证"),
      body: html`<div class="form">
        <div class="banner info small">${raw(icons.lock)}<div class="grow">${reason}</div></div>
        ${fields[kind]}
        ${others.length ? html`<div class="row wrap small"><span class="muted">${$h("换一种方式：")}</span>${others.map((m) => html`<button type="button" class="btn ghost sm" data-switch="${m}">${STEP_UP_LABEL[m]}</button>`)}</div>` : ''}
      </div>`,
      async onSubmit(form) {
        if (kind === 'security_password') {
          if (!form.securityPassword.value) throw new Error($t("请输入二次密码"));
          await api('POST', '/step-up/verify', { securityPassword: form.securityPassword.value });
        } else {
          const code = form.code.value.replace(/\s/g, '');
          if (!/^[0-9]{6}$/.test(code)) throw new Error($t("请输入 6 位验证码"));
          await api('POST', '/step-up/verify', { code, method: kind });
        }
        ok = true;
      },
    });
    const resend = dlg.querySelector('[data-resend]');
    resend?.addEventListener('click', () => withBusy(resend, async () => { await api('POST', '/step-up/start', { method: 'email' }); toast($t("验证码已重新发送"), 'success'); }));
    dlg.querySelector('[data-outbox]')?.addEventListener('click', () => openOutbox());
    dlg.querySelector('[data-setup]')?.addEventListener('click', () => dlg.close());
    dlg.querySelectorAll('[data-switch]').forEach((b) => b.addEventListener('click', () => { next = b.dataset.switch; dlg.close(); }));
    dlg.addEventListener('close', () => resolve(next ? stepUp(reason, next) : ok));
  });
}

/** Email can't reach the user (no SMTP / send failed) and no authenticator: confirm with the login password. */
function passwordStepUp(reason, why) {
  return new Promise((resolve) => {
    let ok = false;
    const dlg = openSheet({
      title: $t("安全验证"),
      submitLabel: $t("验证"),
      body: html`<div class="form">
        <div class="banner info small">${raw(icons.lock)}<div class="grow">${reason}</div></div>
        <p class="muted small">${$h("{0}请输入登录密码完成验证。建议在\"我的 → 账户安全\"开启身份验证器，之后用动态码验证。", why === 'mail_failed' ? $t("验证码邮件发送失败，") : $t("平台暂未配置发信（SMTP），"))}</p>
        <label class="field"><span>${$h("登录密码")}</span><input class="input" type="password" name="password" autocomplete="current-password" autofocus></label>
      </div>`,
      async onSubmit(form) {
        if (!form.password.value) throw new Error($t("请输入密码"));
        await api('POST', '/step-up/verify', { password: form.password.value });
        ok = true;
      },
    });
    dlg.addEventListener('close', () => resolve(ok));
  });
}

/** Runs fn; if the server asks for step-up, verifies and retries once. */
export async function withStepUp(fn, reason) {
  try {
    return await fn();
  } catch (e) {
    if (e.code !== 'step_up_required') throw e;
    if (!(await stepUp(reason))) return undefined;
    return fn();
  }
}

// ---------- local mail viewer (dev only: no SMTP configured) ----------
let devMailEnabled = false;
export const setDevMail = (on) => { devMailEnabled = on; };
const devMail = () => devMailEnabled;
const PURPOSE = { verify_email: $t("邮箱验证"), reset_password: $t("重置密码"), step_up: $t("安全验证码"), password_changed: $t("密码已修改") };

export async function openOutbox() {
  const { items } = await api('GET', '/dev/outbox');
  const linkify = (text) => esc(text).replace(/(https?:\/\/[^\s]+)/g, '<a href="$1">$1</a>');
  const dlg = openSheet({
    title: $t("本地邮件（演示）"),
    body: html`<div class="stack">
      <div class="banner warn small">${raw(icons.alert)}<div class="grow">${$h("未配置 SMTP，邮件只记录在本地。生产环境会真实发送到邮箱。")}</div></div>
      ${items.length ? items.map((m) => html`<div class="mail">
        <div class="row between"><b>${m.subject}</b><span class="pill">${PURPOSE[m.purpose] ?? m.purpose}</span></div>
        <div class="small muted">${new Date(m.createdAt).toLocaleString(lang)}</div>
        <pre class="mail-body">${raw(linkify(m.bodyText ?? $t("（正文未保存）")))}</pre></div>`) : html`<p class="muted">${$h("暂无邮件")}</p>`}
    </div>`,
  });
  dlg.querySelectorAll('.mail-body a').forEach((a) => a.addEventListener('click', () => dlg.close()));
}

/** Wraps an async click handler with a loading state and error toast. */
export async function withBusy(btn, fn) {
  if (btn.classList.contains('loading')) return;
  btn.classList.add('loading');
  try {
    return await fn();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.classList.remove('loading');
  }
}

// ---------- icons (lucide-style, stroke) ----------
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const icons = {
  home: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>'),
  card: svg('<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19"/><path d="M6.5 15h4"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/>'),
  user: svg('<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  back: svg('<path d="m15 18-6-6 6-6"/>'),
  eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svg('<path d="m3 3 18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  snow: svg('<path d="M12 2v20M4.9 4.9l14.2 14.2M2 12h20M4.9 19.1 19.1 4.9"/>'),
  play: svg('<path d="m7 4 13 8-13 8Z"/>'),
  topup: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
  trash: svg('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>'),
  shield: svg('<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6Z"/><path d="m9 12 2 2 4-4"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  alert: svg('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>'),
  logout: svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>'),
  wallet: svg('<path d="M3 7a2 2 0 0 1 2-2h13v4"/><path d="M3 7v11a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1-2-2Z"/><circle cx="16" cy="14.5" r="1.2"/>'),
  bolt: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7Z"/>'),
  check: svg('<path d="m5 12 5 5 9-10"/>'),
  bag: svg('<path d="M5 8h14l-1 12H6Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>'),
  coffee: svg('<path d="M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Z"/><path d="M17 10h1.5a2.5 2.5 0 0 1 0 5H17M8 2v3M12 2v3"/>'),
  car: svg('<path d="M5 17h14v-5l-2-5H7l-2 5Z"/><circle cx="7.5" cy="17.5" r="1.5"/><circle cx="16.5" cy="17.5" r="1.5"/>'),
  code: svg('<path d="m8 8-4 4 4 4M16 8l4 4-4 4"/>'),
  lock: svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  mail: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  key: svg('<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/>'),
  users: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c1-3.5 3.5-5.5 6.5-5.5s5.5 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5c1.8.7 3 2.6 3.5 5.5"/>'),
  gift: svg('<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8S10.5 3 8 3a2.5 2.5 0 0 0 0 5M12 8s1.5-5 4-5a2.5 2.5 0 0 1 0 5"/>'),
  tag: svg('<path d="M3 12V4h8l10 10-8 8Z"/><circle cx="7.5" cy="8.5" r="1.3"/>'),
  file: svg('<path d="M14 3H6v18h12V7Z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>'),
  grid: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3Z"/>'),
  plane: svg('<path d="M10 14 3 11l1-2 8 1 5-6h2l-2 7 3 1 1 2-4 .5L15 21h-2l-1-5Z"/>'),
};
