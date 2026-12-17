import {
  $, $$, api, html, raw, icons, money, toMinor, fmtDate, dayLabel, toast, openSheet, confirmSheet, withBusy, CURRENCIES,
  hashRoute, withStepUp, openOutbox, setDevMail, fractionDigits, site, brandHtml,
} from './lib.js';

// =====================================================================
// state & routing
// =====================================================================
const state = { me: null };
const app = document.getElementById('app');
let renderSeq = 0;

const routes = [
  [/^\/?$/, overviewPage, 'home'],
  [/^\/cards$/, cardsPage, 'cards'],
  [/^\/cards\/([0-9a-f-]{36})$/, cardDetailPage, 'cards'],
  [/^\/transactions$/, transactionsPage, 'transactions'],
  [/^\/profile$/, profilePage, 'profile'],
  [/^\/deposits$/, depositsPage, 'profile'],
  [/^\/deposits\/([0-9a-f-]{36})$/, depositPage, 'profile'],
];
const authRoutes = { '/login': 'login', '/register': 'register', '/forgot': 'forgot', '/reset-password': 'reset' };

const path = () => hashRoute().path;
const go = (p) => { if (location.hash.replace(/^#/, '') === p) route(); else location.hash = p; };

async function loadMe() {
  try {
    state.me = await api('GET', '/me');
    setDevMail(state.me.features.devTools);
  } catch (e) {
    if (e.status !== 401) throw e;
    state.me = null;
  }
  return state.me;
}

async function route() {
  const seq = ++renderSeq;
  const p = path();
  if (p === '/verify-email') return renderVerifyEmail(hashRoute().query.get('token'));
  if (authRoutes[p]) {
    if (state.me && p !== '/reset-password') return go('/');
    return renderAuth(authRoutes[p], hashRoute().query);
  }
  if (!state.me) return p === '/' ? renderLanding() : go('/login');
  const match = routes.map(([re, page, nav]) => [p.match(re), page, nav]).find(([m]) => m);
  if (!match) return go('/');
  const [m, page, nav] = match;
  ensureShell(nav);
  const content = $('#content');
  content.innerHTML = String(skeleton());
  window.scrollTo(0, 0);
  try {
    await page(content, m.slice(1), () => seq !== renderSeq);
  } catch (e) {
    if (seq !== renderSeq) return;
    content.innerHTML = String(html`<div class="panel empty">${raw(icons.alert)}<h3>加载失败</h3><p>${e.message}</p>
      <p class="mt"><button class="btn" data-retry>重试</button></p></div>`);
    $('[data-retry]', content)?.addEventListener('click', route);
  }
}
const rerender = () => route();

window.addEventListener('hashchange', route);
window.addEventListener('auth:required', () => {
  if (state.me) {
    state.me = null;
    toast('登录已过期，请重新登录', 'error');
    go('/login');
  }
});

// =====================================================================
// shell
// =====================================================================
const NAV = [
  ['home', '/', '总览', icons.home],
  ['cards', '/cards', '卡片', icons.card],
  ['transactions', '/transactions', '交易', icons.list],
  ['profile', '/profile', '我的', icons.user],
];
const brand = brandHtml(icons.card);

function ensureShell(active) {
  if (!$('#content')) {
    app.innerHTML = String(html`
      <div class="shell">
        <aside class="sidebar">
          ${brand}
          ${NAV.map(([k, href, label, icon]) => html`<a class="nav-link" data-nav="${k}" href="#${href}">${raw(icon)}<span>${label}</span></a>`)}
          <div class="sidebar-foot">
            <a class="nav-link hidden" data-admin href="/admin/">${raw(icons.settings)}<span>管理后台</span></a>
            <div class="email" data-email></div>
            <button class="btn ghost sm" data-logout>${raw(icons.logout)}退出登录</button>
          </div>
        </aside>
        <div class="main">
          <header class="topbar">${brand}<a class="btn ghost icon" href="#/profile" aria-label="我的">${raw(icons.user)}</a></header>
          <main class="content" id="content"></main>
        </div>
        <nav class="tabbar" aria-label="主导航">
          ${NAV.map(([k, href, label, icon]) => html`<a class="tab" data-nav="${k}" href="#${href}">${raw(icon)}<span>${label}</span></a>`)}
        </nav>
      </div>`);
    $('[data-logout]').addEventListener('click', logout);
  }
  $('[data-email]').textContent = state.me.user.email;
  $('[data-admin]').classList.toggle('hidden', state.me.user.role !== 'admin');
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === active));
}

async function logout() {
  await api('POST', '/auth/logout').catch(() => {});
  state.me = null;
  app.innerHTML = '';
  go('/login');
}

const skeleton = () => html`
  <div class="stack">
    <div class="skeleton sk-title"></div>
    <div class="balances"><div class="skeleton sk-tile"></div><div class="skeleton sk-tile"></div></div>
    <div class="skeleton sk-list"></div>
  </div>`;

// =====================================================================
// labels & small renderers
// =====================================================================
const CARD_STATUS = {
  ACTIVE: ['正常', 'ok'], INACTIVE: ['已冻结', 'info'], CREATING: ['开通中', 'warn'], PENDING: ['开通中', 'warn'],
  CLOSED: ['已注销', ''], EXPIRED: ['已过期', ''], FAILED: ['开卡失败', 'bad'], BLOCKED: ['已锁定', 'bad'],
  LOST: ['已挂失', 'bad'], STOLEN: ['已挂失', 'bad'], UNKNOWN: ['未知', ''],
};
const TERMINAL = new Set(['CLOSED', 'EXPIRED', 'FAILED', 'LOST', 'STOLEN']);
const TX_STATUS = {
  PENDING: ['处理中', 'warn'], CLEARED: ['已入账', 'ok'], REVERSED: ['已撤销', ''], EXPIRED: ['已过期', ''],
  DECLINED: ['已拒绝', 'bad'], REFUNDED: ['已退款', 'info'],
};
const DECLINE = {
  insufficient_funds: '钱包余额不足', per_transaction_limit_exceeded: '超出单笔限额', card_not_active: '卡片不可用',
  merchant_category_not_allowed: '商户类型不允许', merchant_country_not_allowed: '商户国家不允许', card_limit_exceeded: '超出卡片额度',
  single_use_card_already_used: '一次性卡已使用', currency_not_supported: '币种不支持', card_not_found: '卡片不存在',
};
const FUNDING = { PREFUNDED: '预存额度', WALLET: '钱包扣款' };
const MERCHANTS = [
  ['Starbucks', '5814', '餐饮'], ['Whole Foods', '5411', '超市'], ['GitHub', '5734', '软件服务'],
  ['Uber', '4121', '出行'], ['Delta Air Lines', '3058', '机票'], ['Lucky Casino', '7995', '博彩'],
];

const pill = ([label, tone]) => html`<span class="pill ${tone}">${label}</span>`;
const variant = (id) => `v${[...id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 6}`;
const last4 = (card) => (card.maskedPan ?? '').replace(/\D/g, '').slice(-4) || '····';
const groupPan = (pan) => pan.replace(/(.{4})/g, '$1 ').trim();
const cardTitle = (c) => c.nickname || `虚拟卡 ${last4(c)}`;

function mccIcon(mcc = '') {
  const n = Number(mcc);
  if (['5814', '5812', '5813'].includes(mcc)) return icons.coffee;
  if (['5411', '5311', '5399'].includes(mcc)) return icons.bag;
  if (['4121', '4111', '4131'].includes(mcc)) return icons.car;
  if (['5734', '5817', '5818', '7372'].includes(mcc)) return icons.code;
  if ((n >= 3000 && n <= 3350) || mcc === '4511') return icons.plane;
  return icons.card;
}

function vcard(card, { lg = false, link = false, secret = null } = {}) {
  const status = card.status;
  const dim = TERMINAL.has(status) || status === 'INACTIVE';
  const overlay = status === 'INACTIVE' ? '已冻结' : TERMINAL.has(status) ? CARD_STATUS[status]?.[0] : status === 'CREATING' || status === 'PENDING' ? '开通中' : null;
  const pan = secret ? groupPan(secret.pan) : `•••• •••• •••• ${last4(card)}`;
  const exp = secret ? `${String(secret.expiryMonth).padStart(2, '0')}/${String(secret.expiryYear).slice(-2)}` : '••/••';
  const inner = html`
    <div class="top"><span class="name">${cardTitle(card)}</span><span class="tag">${FUNDING[card.fundingMode]}</span></div>
    <div class="chip"></div>
    <div class="pan">${pan}</div>
    <div class="bottom">
      <div><div class="k">有效期</div><div class="v">${exp}</div></div>
      ${secret ? html`<div><div class="k">CVV</div><div class="v">${secret.cvv}</div></div>` : ''}
      <div class="brandmark">${card.brand ?? 'VISA'}</div>
    </div>
    ${overlay ? html`<div class="overlay"><span>${overlay}</span></div>` : ''}`;
  const cls = `vcard ${variant(card.id)} ${lg ? 'lg' : ''} ${dim ? 'dim' : ''}`;
  return link ? html`<a class="${cls}" href="#/cards/${card.id}" aria-label="${cardTitle(card)}">${inner}</a>` : html`<div class="${cls}">${inner}</div>`;
}

function txAmount(t) {
  if (t.status === 'REFUNDED' || (t.refundedAmount > 0 && t.capturedAmount === 0)) return [`+${money(t.refundedAmount, t.currency)}`, 'credit'];
  const v = (t.capturedAmount || t.authorizedAmount) + (t.feeAmount || 0);
  return [`-${money(v, t.currency)}`, ''];
}

function txList(items, { showCard = false } = {}) {
  if (!items.length) {
    return html`<div class="empty">${raw(icons.list)}<h3>暂无交易</h3><p class="small">卡片产生的消费、退款会显示在这里</p></div>`;
  }
  let lastDay = '';
  return html`<div class="list">${items.map((t) => {
    const day = dayLabel(t.createdAt);
    const header = day !== lastDay ? html`<div class="list-date">${day}</div>` : '';
    lastDay = day;
    const [amt, tone] = txAmount(t);
    const sub = [
      fmtDate(t.createdAt),
      showCard && t.card ? (t.card.nickname || `尾号 ${(t.card.maskedPan ?? '').slice(-4)}`) : null,
      t.merchantCurrency ? `外币 ${t.merchantCurrency}` : null,
      t.feeAmount > 0 ? `含换汇费 ${money(t.feeAmount, t.currency)}` : null,
    ].filter(Boolean).join(' · ');
    return html`${header}<div class="list-item">
      <div class="ico">${raw(mccIcon(t.merchant?.categoryCode))}</div>
      <div class="grow"><div class="title">${t.merchant?.name || '卡片交易'}</div><div class="sub">${sub}</div></div>
      <div class="amt ${tone}">${amt}<div>${pill(TX_STATUS[t.status] ?? [t.status, ''])}${t.needsReview ? html` <span class="pill warn" title="${t.reviewNote ?? ''}">待核查</span>` : ''}</div></div>
    </div>`;
  })}</div>`;
}

function verifyBanner() {
  if (state.me.user.emailVerified) return '';
  return html`<div class="banner warn">${raw(icons.mail)}<div class="grow"><b>请验证邮箱</b><div class="small">验证邮件已发送至 ${state.me.user.email}，验证后即可开卡</div></div>
    <div class="row wrap">${state.me.features.devTools ? html`<button class="btn sm" data-outbox>查看邮件</button>` : ''}<button class="btn sm" data-resend>重新发送</button></div></div>`;
}

function kycBanner(ch) {
  if (!state.me.user.emailVerified) return verifyBanner();
  const k = state.me.kyc;
  if (k?.status === 'REJECTED' || k?.status === 'REVOKED') {
    return html`<div class="banner warn">${raw(icons.alert)}<div class="grow"><b>${k.status === 'REVOKED' ? '实名资料需要重新提交' : '实名认证未通过'}</b><div class="small">${k.rejectReason || '请检查资料后重新提交'}。不影响继续使用不记名卡。</div></div>
      <button class="btn sm" data-kyc>重新提交</button></div>`;
  }
  const issuer = issuerBanner(k);
  if (issuer) return issuer;
  // No cardholder yet is fine: one is created on the first card.
  if (!ch) return '';
  if (ch.status === 'PENDING' || ch.status === 'INCOMPLETE') {
    return html`<div class="banner warn">${raw(icons.clock)}<div class="grow"><b>发卡机构审核中</b><div class="small">通常几分钟内完成，通过后即可开卡</div></div>
      <button class="btn sm" data-kyc-refresh>${raw(icons.refresh)}刷新状态</button></div>`;
  }
  if (ch.status === 'DISABLED') {
    return html`<div class="banner danger">${raw(icons.alert)}<div class="grow"><b>持卡人已停用</b><div class="small">请联系客服处理</div></div></div>`;
  }
  return '';
}

/** Platform-approved identity the issuer has not verified yet: what is going on, and what the user can do. */
function issuerBanner(k) {
  const v = k?.status === 'APPROVED' ? k.issuer : null;
  if (!v || v.status === 'READY' || v.status === 'NOT_STARTED' || v.status === 'NOT_REQUIRED') return '';
  const refresh = html`<button class="btn sm" data-kyc-refresh>${raw(icons.refresh)}刷新状态</button>`;
  if (v.status === 'ACTION_REQUIRED') {
    const more = v.questions?.length ? html`<div class="small">发卡机构还要求补充：${v.questions.join('、')}，请联系客服处理。</div>` : '';
    if (!v.liveness) return html`<div class="banner warn">${raw(icons.alert)}<div class="grow"><b>发卡机构需要补充资料</b>${more}</div>${refresh}</div>`;
    return html`<div class="banner warn">${raw(icons.shield)}<div class="grow"><b>请完成活体检测</b>
      <div class="small">发卡机构需要确认是你本人。请用<b>带摄像头的手机</b>打开链接，并准备好实名时使用的证件${v.liveness.expiresAt ? `，${fmtDate(v.liveness.expiresAt)} 前有效` : ''}。完成后通常几分钟内通过。</div>${more}</div>
      <div class="row wrap"><a class="btn sm primary" href="${v.liveness.url}" target="_blank" rel="noopener noreferrer">开始检测</a>
      <button class="btn sm" data-liveness-copy="${v.liveness.url}">${raw(icons.copy)}复制链接</button>${refresh}</div></div>`;
  }
  if (v.status === 'FAILED' || v.status === 'DISABLED') {
    return html`<div class="banner danger">${raw(icons.alert)}<div class="grow"><b>实名核验异常</b><div class="small">实名信息未能通过发卡机构核验，请联系客服处理</div></div></div>`;
  }
  return html`<div class="banner warn">${raw(icons.clock)}<div class="grow"><b>发卡机构正在核验你的实名信息</b><div class="small">平台审核已通过，发卡机构核验通常几分钟内完成，通过后即可开实名卡</div></div>${refresh}</div>`;
}

function bindKyc(root) {
  $$('[data-liveness-copy]', root).forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.livenessCopy); toast('已复制，请在手机上打开', 'success'); } catch { toast('复制失败，请手动复制', 'error'); }
  }));
  $$('[data-kyc]', root).forEach((b) => b.addEventListener('click', openKycSheet));
  $$('[data-outbox]', root).forEach((b) => b.addEventListener('click', () => withBusy(b, openOutbox)));
  $$('[data-resend]', root).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    await api('POST', '/me/resend-verification');
    toast('验证邮件已发送', 'success');
  })));
  const r = $('[data-kyc-refresh]', root);
  r?.addEventListener('click', () => withBusy(r, async () => {
    if (state.me.cardholder) await api('POST', '/cardholder/refresh');
    await loadMe();
    const [label, tone] = realNameState(state.me.kyc);
    toast(tone === 'ok' ? '实名认证已通过' : `当前状态：${label}`, tone === 'ok' ? 'success' : 'info');
    rerender();
  }));
}

const canIssue = () => state.me.user.emailVerified && (!state.me.cardholder || state.me.cardholder.status === 'READY');
/** [label, tone] of the platform real-name verification. */
const REAL_NAME = { NONE: ['未实名', ''], PENDING: ['审核中', 'warn'], APPROVED: ['已实名', 'ok'], REJECTED: ['未通过', 'bad'], REVOKED: ['需重新提交', 'warn'] };
/** After platform approval: the issuer's own verification, until it is READY. */
const ISSUER_STATE = { REVIEW: ['发卡机构核验中', 'warn'], ACTION_REQUIRED: ['待完成活体检测', 'warn'], FAILED: ['核验异常', 'bad'], DISABLED: ['核验异常', 'bad'] };
const realNameState = (k) => {
  const v = k?.status === 'APPROVED' ? k.issuer : null;
  if (v?.status === 'ACTION_REQUIRED' && !v.liveness) return ['待补充资料', 'warn'];
  return (v && ISSUER_STATE[v.status]) || REAL_NAME[k?.status ?? 'NONE'];
};

// =====================================================================
// pages
// =====================================================================
async function overviewPage(root, _p, stale) {
  const [me, cards, txs] = await Promise.all([loadMe(), api('GET', '/cards'), api('GET', '/transactions')]);
  if (stale()) return;
  const balances = me.balances.length ? me.balances : [{ currency: 'USD', available: 0, held: 0, reserved: 0 }];
  const live = cards.items.filter((c) => !TERMINAL.has(c.status));
  root.innerHTML = String(html`
    <div class="page-head">
      <div><h1>总览</h1><p class="sub muted small">${me.user.email}</p></div>
      <div class="row">
        ${me.features.deposits ? html`<button class="btn" data-deposit>${raw(icons.wallet)}充值</button>` : ''}
        ${canIssue() ? html`<button class="btn primary" data-issue>${raw(icons.plus)}申请新卡</button>` : ''}
      </div>
    </div>
    ${kycBanner(me.cardholder)}
    <div class="balances">${balances.map((b) => html`
      <div class="balance">
        <div class="label">可用余额 · ${b.currency}</div>
        <div class="amount">${money(b.available, b.currency)}</div>
        <div class="meta"><div>冻结中<b>${money(b.held, b.currency)}</b></div><div>卡内预存<b>${money(b.reserved, b.currency)}</b></div></div>
      </div>`)}
    </div>

    <div class="section-title"><h2>我的卡片</h2><a href="#/cards" class="small">全部 ${cards.items.length} 张</a></div>
    ${live.length
      ? html`<div class="scroller">${live.slice(0, 6).map((c) => vcard(c, { link: true }))}</div>`
      : html`<div class="panel empty">${raw(icons.card)}<h3>还没有卡片</h3><p class="small">${canIssue() ? '申请一张虚拟卡，即刻用于线上消费' : '验证邮箱后即可申请'}</p>
          ${canIssue() ? html`<p class="mt"><button class="btn primary" data-issue>${raw(icons.plus)}申请新卡</button></p>` : ''}</div>`}

    <div class="section-title"><h2>最近交易</h2><a href="#/transactions" class="small">查看全部</a></div>
    <div class="panel">${txList(txs.items.slice(0, 6), { showCard: true })}</div>`);
  bindKyc(root);
  $$('[data-issue]', root).forEach((b) => b.addEventListener('click', openIssueSheet));
  $('[data-deposit]', root)?.addEventListener('click', openDepositSheet);
}

async function cardsPage(root, _p, stale) {
  const [cards] = await Promise.all([api('GET', '/cards'), loadMe()]);
  if (stale()) return;
  const live = cards.items.filter((c) => !TERMINAL.has(c.status));
  const dead = cards.items.filter((c) => TERMINAL.has(c.status));
  root.innerHTML = String(html`
    <div class="page-head">
      <div><h1>我的卡片</h1><p class="sub muted small">${live.length} 张可用</p></div>
      ${canIssue() ? html`<button class="btn primary" data-issue>${raw(icons.plus)}申请新卡</button>` : ''}
    </div>
    ${kycBanner(state.me.cardholder)}
    <div class="cards-grid">
      ${live.map((c) => vcard(c, { link: true }))}
      ${canIssue() ? html`<button class="new-card" data-issue><div>${raw(icons.plus)}申请新卡</div></button>` : ''}
    </div>
    ${!live.length && !canIssue() ? html`<div class="panel empty">${raw(icons.card)}<h3>还没有卡片</h3><p class="small">验证邮箱后即可申请</p></div>` : ''}
    ${dead.length ? html`<div class="section-title"><h2>已失效</h2></div><div class="cards-grid">${dead.map((c) => vcard(c, { link: true }))}</div>` : ''}`);
  bindKyc(root);
  $$('[data-issue]', root).forEach((b) => b.addEventListener('click', openIssueSheet));
}

async function cardDetailPage(root, [id], stale) {
  const card = await api('GET', `/cards/${id}`);
  const issued = Boolean(card.providerCardId);
  const [limits, txs] = await Promise.all([
    issued ? api('GET', `/cards/${id}/limits`).catch(() => null) : null,
    api('GET', `/cards/${id}/transactions`),
  ]);
  if (stale()) return;
  const live = !TERMINAL.has(card.status) && issued;
  const c = card.currency;
  const lim = (iv) => card.controls.limits.find((l) => l.interval === iv);
  const remainingAll = limits?.limits.find((l) => l.interval === 'ALL_TIME');
  const perTx = lim('PER_TRANSACTION');
  const devTools = state.me.features.devTools;

  root.innerHTML = String(html`
    <a class="back" href="#/cards">${raw(icons.back)}我的卡片</a>
    <div class="page-head"><div><h1>${cardTitle(card)}</h1><p class="sub">${pill(CARD_STATUS[card.status] ?? [card.status, ''])}</p></div></div>
    <div class="grid-detail">
      <div class="stack">
        <div data-visual>${vcard(card, { lg: true })}</div>
        <div data-secret></div>
        ${live ? html`<div class="actions">
          <button class="btn" data-reveal>${raw(icons.eye)}<span>查看卡号</span></button>
          ${card.status === 'ACTIVE' ? html`<button class="btn" data-freeze>${raw(icons.snow)}<span>冻结</span></button>` : ''}
          ${card.status === 'INACTIVE' ? html`<button class="btn" data-unfreeze>${raw(icons.play)}<span>解冻</span></button>` : ''}
          ${card.fundingMode === 'PREFUNDED' && !card.controls.singleUse ? html`<button class="btn" data-topup>${raw(icons.topup)}<span>充值</span></button>` : ''}
          <button class="btn danger" data-close>${raw(icons.trash)}<span>注销</span></button>
        </div>` : ''}
        ${card.failureReason ? html`<div class="banner danger">${raw(icons.alert)}<div class="grow small">${card.failureReason}</div></div>` : ''}
      </div>
      <div class="stack">
        <div class="panel panel-pad">
          <dl class="kv">
            <div><dt>资金模式</dt><dd>${FUNDING[card.fundingMode]}</dd></div>
            <div><dt>币种</dt><dd>${c}</dd></div>
            ${card.fundingMode === 'PREFUNDED' ? html`<div><dt>卡内额度</dt><dd>${money(card.allocatedAmount, c)}</dd></div>` : ''}
            ${remainingAll ? html`<div><dt>剩余可用</dt><dd>${money(remainingAll.remaining, c)}</dd></div>` : ''}
            ${card.fundingMode === 'WALLET' ? html`<div><dt>可用余额（钱包）</dt><dd>${money(walletBalance(c).available, c)}</dd></div>` : ''}
            ${perTx ? html`<div><dt>单笔限额</dt><dd>${money(perTx.amount, c)}</dd></div>` : ''}
            <div><dt>使用次数</dt><dd>${card.controls.singleUse ? '一次性' : '不限'}</dd></div>
            ${card.issueFee > 0 ? html`<div><dt>开卡费</dt><dd>${money(card.issueFee, c)}</dd></div>` : ''}
            <div><dt>开卡时间</dt><dd>${fmtDate(card.createdAt, false)}</dd></div>
          </dl>
        </div>
        ${devTools && live ? html`
          <form class="panel panel-pad dev form" data-sim>
            <div class="row between"><h3>模拟一笔消费</h3><span class="badge">本地演示</span></div>
            <div class="fields-2">
              <label class="field"><span>商户</span><select class="input" name="merchant">${MERCHANTS.map(([n, m, l]) => html`<option value="${n}|${m}">${n}（${l}）</option>`)}</select></label>
              <label class="field"><span>金额（${c}）</span><input class="input" name="amount" inputmode="decimal" value="12.50" required></label>
            </div>
            <label class="field"><span>商户币种</span><select class="input" name="merchantCurrency">${[c, ...['USD', 'EUR', 'GBP', 'JPY', 'HKD'].filter((x) => x !== c)].map((x) => html`<option value="${x}">${x === c ? `${x}（同卡币种）` : `${x}（外币，收换汇费）`}</option>`)}</select></label>
            <label class="field"><span>结果</span><select class="input" name="outcome">
              <option value="clear">授权并入账</option><option value="pending">仅授权（处理中）</option>
              <option value="reverse">授权后撤销</option><option value="refund">商户退款</option></select></label>
            <button class="btn primary" type="submit">${raw(icons.bolt)}发起模拟交易</button>
          </form>` : ''}
        <div class="panel">
          <div class="panel-head"><h3>交易记录</h3>${issued ? html`<button class="btn ghost sm" data-sync>${raw(icons.refresh)}同步</button>` : ''}</div>
          ${txList(txs.items)}
        </div>
      </div>
    </div>`);

  const act = (sel, fn) => { const b = $(sel, root); b?.addEventListener('click', () => withBusy(b, fn)); };
  act('[data-freeze]', async () => { await api('POST', `/cards/${id}/freeze`); toast('卡片已冻结', 'success'); rerender(); });
  act('[data-unfreeze]', async () => { await api('POST', `/cards/${id}/unfreeze`); toast('卡片已解冻', 'success'); rerender(); });
  act('[data-sync]', async () => {
    const r = await api('POST', `/cards/${id}/sync`);
    toast(r.applied ? `已同步 ${r.applied} 条新记录` : '已是最新', 'success');
    if (r.applied) rerender();
  });
  $('[data-topup]', root)?.addEventListener('click', () => openTopUpSheet(card));
  $('[data-close]', root)?.addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: '注销卡片',
      message: card.fundingMode === 'PREFUNDED' ? '注销后卡片将无法使用，未使用的额度会退回钱包。此操作不可撤销。' : '注销后卡片将无法使用，此操作不可撤销。',
      confirmLabel: '确认注销', danger: true,
    });
    if (!ok) return;
    try {
      await api('POST', `/cards/${id}/close`);
      toast('卡片已注销', 'success');
      await loadMe();
      rerender();
    } catch (e) { toast(e.message, 'error'); }
  });

  // ---- reveal sensitive details: fetched on demand, never cached, auto-hidden after 30s ----
  let hideTimer;
  const reveal = $('[data-reveal]', root);
  let frameListener;
  const hide = () => {
    clearInterval(hideTimer);
    if (frameListener) window.removeEventListener('message', frameListener);
    frameListener = undefined;
    $('[data-visual]', root).innerHTML = String(vcard(card, { lg: true }));
    $('[data-secret]', root).innerHTML = '';
    if (reveal) reveal.innerHTML = String(html`${raw(icons.eye)}<span>查看卡号</span>`);
  };
  reveal?.addEventListener('click', () => withBusy(reveal, async () => {
    if ($('[data-secret]', root).childElementCount) return hide();
    const s = await withStepUp(() => api('GET', `/cards/${id}/sensitive`), '查看完整卡号和 CVV 前需要验证身份');
    if (!s || stale()) return;
    const startCountdown = () => {
      let left = 30;
      const tick = () => {
        const el = $('[data-countdown]', root);
        if (!el || stale()) return clearInterval(hideTimer);
        el.textContent = `${left} 秒后自动隐藏，请勿截图或分享`;
        if (left-- <= 0) hide();
      };
      tick();
      hideTimer = setInterval(tick, 1000);
    };
    reveal.innerHTML = String(html`${raw(icons.eyeOff)}<span>隐藏</span>`);
    if (s.mode === 'iframe') {
      // Card data is rendered by the issuer inside its own iframe; it never passes through this app.
      const src = new URL(s.url, location.href);
      $('[data-secret]', root).innerHTML = String(html`<div class="secret">
        <div class="secure-frame loading" data-frame-box><div class="small muted" data-frame-status>正在安全加载卡片信息…</div></div>
        <div class="small muted">卡号由发卡机构的安全页面直接显示，本平台不经手、不保存</div>
        <div class="countdown" data-countdown></div></div>`);
      const frame = document.createElement('iframe');
      frame.title = '卡片信息';
      frame.src = src.href;
      frame.setAttribute('allow', 'clipboard-write');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      $('[data-frame-box]', root).append(frame);
      frameListener = (ev) => {
        if (stale()) return window.removeEventListener('message', frameListener);
        // Exact origin + our card's prefix only; ignore everything else.
        if (ev.source !== frame.contentWindow || ev.origin !== src.origin) return;
        const type = ev.data && typeof ev.data.type === 'string' ? ev.data.type : '';
        if (!type.startsWith(s.messagePrefix)) return;
        const what = type.slice(s.messagePrefix.length);
        const box = $('[data-frame-box]', root);
        if (!box) return;
        if (what === 'loaded') box.classList.remove('loading');
        else if (what === 'resize' && Number.isFinite(ev.data.height)) frame.style.height = `${Math.min(Math.max(ev.data.height, 60), 600)}px`;
        else if (what === 'error') {
          box.classList.remove('loading');
          box.classList.add('failed');
          const st = $('[data-frame-status]', root);
          if (st) st.textContent = '卡片信息加载失败，请稍后重试';
        }
      };
      window.addEventListener('message', frameListener);
      startCountdown();
      return;
    }
    $('[data-visual]', root).innerHTML = String(vcard(card, { lg: true, secret: s }));
    const exp = `${String(s.expiryMonth).padStart(2, '0')}/${String(s.expiryYear).slice(-2)}`;
    $('[data-secret]', root).innerHTML = String(html`<div class="secret">
      ${[['卡号', groupPan(s.pan), s.pan], ['有效期', exp, exp], ['CVV', s.cvv, s.cvv]].map(([k, shown, value]) => html`
        <div class="secret-row"><div><div class="k">${k}</div><div class="v">${shown}</div></div>
          <button class="btn ghost icon" data-copy="${value}" aria-label="复制${k}">${raw(icons.copy)}</button></div>`)}
      <div class="countdown" data-countdown></div></div>`);
    $$('[data-copy]', root).forEach((b) => b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); toast('已复制', 'success', 1500); } catch { toast('复制失败，请手动选择', 'error'); }
    }));
    startCountdown();
  }));

  // ---- dev: simulate a payment ----
  const sim = $('[data-sim]', root);
  sim?.addEventListener('submit', (e) => {
    e.preventDefault();
    const btn = $('[type=submit]', sim);
    withBusy(btn, async () => {
      const f = new FormData(sim);
      const amount = toMinor(f.get('amount'), c);
      if (!(amount > 0)) throw new Error('请输入有效金额');
      const [merchantName, mcc] = String(f.get('merchant')).split('|');
      const r = await api('POST', `/dev/cards/${id}/simulate`, { amount, merchantName, mcc, outcome: f.get('outcome'), merchantCurrency: f.get('merchantCurrency') });
      const fee = r.transaction?.feeAmount ? `（含换汇费 ${money(r.transaction.feeAmount, c)}）` : '';
      if (r.decision.approved) toast(`交易已批准：${merchantName} ${money(amount, c)}${fee}`, 'success');
      else toast(`交易被拒绝：${DECLINE[r.decision.reason] ?? r.decision.reason}`, 'error', 4000);
      await loadMe();
      rerender();
    });
  });
}

async function transactionsPage(root, _p, stale) {
  const txs = await api('GET', '/transactions');
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>交易记录</h1><p class="sub muted small">所有卡片的消费与退款</p></div></div>
    <div class="panel">${txList(txs.items, { showCard: true })}</div>`);
}

const bps = (n) => `${+(n / 100).toFixed(2)}%`;

async function profilePage(root, _p, stale) {
  const [me, pricing] = await Promise.all([loadMe(), api('GET', '/pricing?currency=USD')]);
  if (stale()) return;
  const ch = me.cardholder;
  const u = me.user;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>我的</h1></div></div>
    <div class="stack">
      <div class="panel panel-pad">
        <div class="row between"><h2>账户</h2></div>
        <dl class="kv">
          <div><dt>邮箱</dt><dd>${u.email} ${u.emailVerified ? pill(['已验证', 'ok']) : pill(['未验证', 'warn'])}</dd></div>
          <div><dt>注册时间</dt><dd>${fmtDate(u.createdAt, false)}</dd></div>
        </dl>
        ${u.emailVerified ? '' : html`<div class="row wrap mt">${me.features.devTools ? html`<button class="btn sm" data-outbox>${raw(icons.mail)}查看邮件</button>` : ''}<button class="btn sm" data-resend>重新发送验证邮件</button></div>`}
      </div>
      <div class="panel panel-pad">
        <div class="row between"><h2>安全</h2>${u.totpEnabled ? pill(['验证器已开启', 'ok']) : u.securityPasswordEnabled ? pill(['二次密码已设置', 'ok']) : pill(['邮箱验证码', 'info'])}</div>
        <p class="muted small">查看完整卡号、CVV 等敏感操作前需要二次验证，验证后 5 分钟内有效。</p>
        <div class="list sec-list">
          <div class="list-item"><div class="ico">${raw(icons.key)}</div>
            <div class="grow"><div class="title">身份验证器（TOTP）</div><div class="sub">${u.totpEnabled ? '已绑定，二次验证使用动态码' : '使用 Google Authenticator 等 App 生成动态码，比邮件更安全'}</div></div>
            ${u.totpEnabled ? html`<button class="btn sm danger" data-totp-off>关闭</button>` : html`<button class="btn sm primary" data-totp-on>开启</button>`}</div>
          <div class="list-item"><div class="ico">${raw(icons.shield)}</div>
            <div class="grow"><div class="title">二次密码</div><div class="sub">${u.securityPasswordEnabled ? '已设置，二次验证时可直接输入，不用等邮件' : '单独设置一个验证密码（不同于登录密码），二次验证时直接输入，不用等邮件'}</div></div>
            <div class="row">${u.securityPasswordEnabled ? html`<button class="btn sm" data-spw-set>修改</button><button class="btn sm danger" data-spw-off>关闭</button>` : html`<button class="btn sm primary" data-spw-set>设置</button>`}</div></div>
          <div class="list-item"><div class="ico">${raw(icons.lock)}</div>
            <div class="grow"><div class="title">登录密码</div><div class="sub">忘记密码可通过邮箱重置，重置后所有设备会退出登录</div></div>
            <a class="btn sm" href="#/forgot" data-reset-pw>重置</a></div>
        </div>
      </div>
      <div class="panel panel-pad">
        <h2>费率说明</h2>
        <dl class="kv">
          ${pricing.products.map((p) => html`<div><dt>开卡费 · ${p.name}</dt><dd>${issueFeeText(p, p.issueFee, p.singleUseIssueFee)}</dd></div>`)}
          ${pricing.products.length ? '' : html`<div><dt>开卡费</dt><dd>${issueFeeText(pricing.defaults, pricing.defaultIssueFee, pricing.defaultSingleUseIssueFee)}</dd></div>`}
          <div><dt>充值手续费（USD）</dt><dd>${depositFeeText(pricing.deposit, 'USD')}</dd></div>
          <div><dt>外币消费换汇费</dt><dd>${pricing.fx.defaultBps ? bps(pricing.fx.defaultBps) : '免费'}</dd></div>
          ${Object.entries(pricing.fx.byCurrency).map(([cur, v]) => html`<div><dt>换汇费 · ${cur} 消费</dt><dd>${v ? bps(v) : '免费'}</dd></div>`)}
          ${pricing.products.filter((p) => p.fxOwn).map((p) => html`<div><dt>换汇费 · ${p.name}</dt><dd>${p.fxBps ? bps(p.fxBps) : '免费'}</dd></div>`)}
        </dl>
      </div>
      ${me.referral ? html`<div class="panel panel-pad">
        <div class="row between"><h2>我的推广</h2>${me.referral.commissionBps !== null ? pill([`佣金比例 ${bps(me.referral.commissionBps)}`, 'ok']) : ''}</div>
        <p class="muted small">用户用你的开卡券开卡后成为你的下级。下级支付的开卡费、充值手续费、换汇费，按你的佣金比例实时返到你的钱包。</p>
        <dl class="kv"><div><dt>下级</dt><dd>${me.referral.referrals} 人</dd></div>
          <div><dt>累计佣金</dt><dd>${me.referral.earned.length ? me.referral.earned.map((e) => money(e.amount, e.currency)).join('、') : '—'}</dd></div></dl>
        <button class="btn" data-referrals>${raw(icons.gift)}推广券与明细</button></div>` : ''}
      ${u.role === 'admin' ? html`<a class="btn block lg" href="/admin/">${raw(icons.settings)}进入管理后台</a>` : ''}
      <div class="panel panel-pad">
        <div class="row between"><h2>实名认证</h2>${pill(realNameState(me.kyc))}</div>
        ${me.kyc.status === 'APPROVED'
          ? html`<p class="muted small">${me.kyc.fullName} · ${me.kyc.issuer?.status === 'NOT_REQUIRED' ? '当前发卡渠道只开不记名卡。' : me.kyc.issuer?.status === 'READY' || me.kyc.issuer?.status === 'NOT_STARTED' ? '之后新开的卡为实名卡，已开的卡保持原样。' : '平台审核已通过，还需发卡机构核验通过后才能开实名卡。'}</p>${issuerBanner(me.kyc)}`
          : me.kyc.status === 'PENDING'
            ? html`<p class="muted small">资料已于 ${fmtDate(me.kyc.submittedAt)} 提交，通常 1 个工作日内审核完成。审核期间可正常开卡和用卡（不记名卡）。</p>
                <button class="btn" data-kyc-refresh>${raw(icons.refresh)}刷新状态</button>`
            : html`${me.kyc.status === 'REJECTED' ? html`<p class="small bad-text">未通过：${me.kyc.rejectReason ?? ''}</p>` : ''}
                ${me.kyc.status === 'REVOKED' ? html`<p class="small bad-text">实名已被撤销，请修改后重新提交：${me.kyc.rejectReason ?? ''}</p>` : ''}
                <p class="muted small">目前开出的是不记名卡，无需提交身份资料。上传证件完成实名认证后，新开的卡为实名卡。</p>
                ${me.user.emailVerified ? html`<p><button class="btn" data-kyc>${raw(icons.shield)}${me.kyc.status === 'REJECTED' || me.kyc.status === 'REVOKED' ? '重新提交' : '实名认证'}</button></p>` : ''}`}
      </div>
      <div class="panel panel-pad">
        <div class="row between"><h2>钱包</h2><a href="#/deposits" class="small">充值记录</a></div>
        <dl class="kv">${(me.balances.length ? me.balances : [{ currency: 'USD', available: 0, held: 0, reserved: 0 }]).map((b) => html`
          <div><dt>${b.currency} 可用</dt><dd>${money(b.available, b.currency)}</dd></div>`)}</dl>
        ${me.features.deposits ? html`<button class="btn" data-deposit>${raw(icons.wallet)}充值</button>` : ''}
      </div>
      <button class="btn danger block lg" data-logout2>${raw(icons.logout)}退出登录</button>
    </div>`);
  bindKyc(root);
  $('[data-deposit]', root)?.addEventListener('click', openDepositSheet);
  const refBtn = $('[data-referrals]', root);
  refBtn?.addEventListener('click', () => withBusy(refBtn, openReferralsSheet));
  $('[data-logout2]', root).addEventListener('click', logout);
  $('[data-reset-pw]', root)?.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/auth/forgot', { email: u.email });
      toast('重置密码邮件已发送', 'success');
      if (me.features.devTools) openOutbox();
    } catch (ex) { toast(ex.message, 'error'); }
  });
  const on = $('[data-totp-on]', root);
  on?.addEventListener('click', () => withBusy(on, async () => {
    const setup = await withStepUp(() => api('POST', '/2fa/totp/setup'), '开启验证器前需要先验证身份');
    if (setup) openTotpSheet(setup);
  }));
  const spw = $('[data-spw-set]', root);
  spw?.addEventListener('click', () => openSecurityPasswordSheet(u.securityPasswordEnabled));
  const spwOff = $('[data-spw-off]', root);
  spwOff?.addEventListener('click', async () => {
    const ok = await confirmSheet({ title: '关闭二次密码', message: u.totpEnabled ? '关闭后二次验证使用身份验证器或邮箱验证码。' : '关闭后二次验证将改用邮箱验证码。', confirmLabel: '确认关闭', danger: true });
    if (!ok) return;
    try {
      const r = await withStepUp(() => api('POST', '/2fa/security-password/remove'), '关闭二次密码前需要验证身份');
      if (r) { toast('已关闭二次密码', 'success'); rerender(); }
    } catch (ex) { toast(ex.message, 'error'); }
  });
  const off = $('[data-totp-off]', root);
  off?.addEventListener('click', async () => {
    const ok = await confirmSheet({ title: '关闭身份验证器', message: '关闭后二次验证将改用邮箱验证码。', confirmLabel: '确认关闭', danger: true });
    if (!ok) return;
    try {
      const r = await withStepUp(() => api('POST', '/2fa/totp/disable'), '关闭验证器前需要验证身份');
      if (r) { toast('已关闭身份验证器', 'success'); rerender(); }
    } catch (ex) { toast(ex.message, 'error'); }
  });
}

/** Set or change the second password. Saving needs a fresh step-up (asked for when the save is refused). */
function openSecurityPasswordSheet(changing) {
  openSheet({
    title: changing ? '修改二次密码' : '设置二次密码',
    submitLabel: '保存',
    body: html`<div class="form">
      <p class="small muted">二次密码用于查看卡号、调整资金等敏感操作前的身份验证，至少 6 位，不能和登录密码相同，也不要用 123456、111111 这类简单数字。</p>
      <label class="field"><span>二次密码</span><input class="input" type="password" name="pw" autocomplete="new-password" maxlength="64"></label>
      <label class="field"><span>再次输入</span><input class="input" type="password" name="pw2" autocomplete="new-password" maxlength="64"></label>
    </div>`,
    async onSubmit(form) {
      const pw = form.pw.value;
      if (pw.length < 6) throw new Error('二次密码至少 6 位');
      if (pw !== form.pw2.value) throw new Error('两次输入不一致');
      const r = await withStepUp(() => api('POST', '/2fa/security-password', { password: pw }), changing ? '修改二次密码前需要验证身份' : '设置二次密码前需要验证身份');
      if (!r) throw new Error('需要先完成身份验证');
      toast(changing ? '二次密码已修改' : '二次密码已设置，以后二次验证可直接输入', 'success');
      rerender();
    },
  });
}

const COMMISSION_KIND = { issue: '开卡费', deposit: '充值手续费', fx: '换汇费' };
const couponOffer = (c) => (c.discountType === 'FREE' ? '免开卡费' : c.discountType === 'FIXED' ? `开卡费减 ${money(c.amount, c.currency)}` : `开卡费减 ${bps(c.percentBps)}`);

async function openReferralsSheet() {
  const r = await api('GET', '/referrals');
  const dlg = openSheet({
    title: '我的推广',
    body: html`<div class="stack">
      <h3 class="form-section">我的推广券</h3>
      ${r.coupons.length ? html`<div class="list">${r.coupons.map((c) => html`<div class="list-item"><div class="grow"><div class="title mono">${c.code}</div>
          <div class="sub">${c.name} · ${couponOffer(c)}${c.maxUses ? ` · 已用 ${c.used} / ${c.maxUses}` : ` · 已用 ${c.used}`}${c.expiresAt ? ` · ${fmtDate(c.expiresAt, false)} 截止` : ''}</div></div>
          <button class="btn sm" data-copy-code="${c.code}">${raw(icons.copy)}复制</button></div>`)}</div>` : html`<p class="muted small">还没有分配给你的推广券，请联系客服。</p>`}
      <h3 class="form-section">下级（${r.referrals} 人）</h3>
      ${r.users.length ? html`<div class="list">${r.users.map((x) => html`<div class="list-item"><div class="grow"><div class="title">${x.email}</div><div class="sub">${fmtDate(x.referredAt)} 加入</div></div>
          <b>${x.earned.length ? x.earned.map((e) => money(e.amount, e.currency)).join(' / ') : '—'}</b></div>`)}</div>` : html`<p class="muted small">暂无下级</p>`}
      <h3 class="form-section">佣金明细</h3>
      ${r.commissions.length ? html`<div class="list">${r.commissions.map((c) => html`<div class="list-item"><div class="grow"><div class="title">${c.userEmail} · ${COMMISSION_KIND[c.kind] ?? c.kind}${c.amount < 0 ? '退回' : ''}</div>
          <div class="sub">${fmtDate(c.createdAt)} · 手续费 ${money(c.feeAmount, c.currency)} × ${bps(c.rateBps)}</div></div>
          <b class="${c.amount > 0 ? 'pos' : 'bad-text'}">${c.amount > 0 ? '+' : ''}${money(c.amount, c.currency)}</b></div>`)}</div>` : html`<p class="muted small">暂无佣金</p>`}
    </div>`,
  });
  dlg.querySelectorAll('[data-copy-code]').forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copyCode); toast('券码已复制', 'success', 1500); } catch { toast('复制失败', 'error'); }
  }));
}

function openTotpSheet(setup) {
  openSheet({
    title: '绑定身份验证器',
    submitLabel: '完成绑定',
    body: html`<div class="form">
      <ol class="steps small">
        <li>在手机上打开 Google Authenticator、Microsoft Authenticator 或 1Password</li>
        <li>扫描下方二维码（或手动输入密钥）</li>
        <li>输入 App 显示的 6 位动态码完成绑定</li>
      </ol>
      <div class="qr"><img src="${setup.qrDataUrl}" alt="验证器二维码" width="180" height="180"></div>
      <div class="secret-key"><span class="mono">${setup.secret.replace(/(.{4})/g, '$1 ').trim()}</span>
        <button type="button" class="btn ghost icon" data-copy-secret aria-label="复制密钥">${raw(icons.copy)}</button></div>
      <label class="field"><span>动态码</span><input class="input otp" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••"></label>
    </div>`,
    onOpen(dlg) {
      $('[data-copy-secret]', dlg).addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(setup.secret); toast('已复制密钥', 'success', 1500); } catch { toast('复制失败', 'error'); }
      });
    },
    async onSubmit(form) {
      const code = form.code.value.replace(/\s/g, '');
      if (!/^[0-9]{6}$/.test(code)) throw new Error('请输入 6 位动态码');
      await api('POST', '/2fa/totp/confirm', { code });
      toast('身份验证器已开启', 'success');
      rerender();
    },
  });
}

// =====================================================================
// sheets (dialogs)
// =====================================================================
/** Issue fee text for a product (or the defaults): one figure, or regular / single-use when they differ. */
function issueFeeText(kinds, regular, singleUse, cur = 'USD') {
  const f = (n) => (n ? money(n, cur) : '免费');
  if (!kinds.singleUse || regular === singleUse) return kinds.regular || !kinds.singleUse ? f(regular) : f(singleUse);
  if (!kinds.regular) return f(singleUse);
  return `普通卡 ${f(regular)} · 一次性卡 ${f(singleUse)}`;
}
function productFeePill(p, cur) {
  const only = !p.regular && p.singleUse;
  const fee = only ? p.singleUseIssueFee : p.issueFee;
  if (p.singleUse && p.regular && p.singleUseIssueFee !== p.issueFee) return html`<span class="pill">${issueFeeText(p, p.issueFee, p.singleUseIssueFee, cur)}</span>`;
  return html`<span class="pill ${fee ? '' : 'ok'}">${fee ? money(fee, cur) : '免费开卡'}</span>`;
}
/** Modal shown when a product needs approved real-name verification the user doesn't have yet. */
function kycRequiredDialog(productName, closeIssue) {
  const k = state.me.kyc;
  const pending = k.status === 'PENDING';
  openSheet({
    title: '需要实名认证',
    submitLabel: pending ? '知道了' : k.status === 'REJECTED' || k.status === 'REVOKED' ? '重新提交实名' : '去实名认证',
    body: html`<div class="form">
      <div class="banner info small">${raw(icons.shield)}<div class="grow">「${productName}」需要完成实名认证后才能开卡。</div></div>
      <p class="small muted">${pending
        ? `你的实名资料已于 ${fmtDate(k.submittedAt)} 提交，正在审核中，通过后即可开这个产品的卡。现在也可以先选择其它卡产品。`
        : k.status === 'REJECTED' || k.status === 'REVOKED' ? `上次实名${k.status === 'REVOKED' ? '已被撤销' : '未通过'}：${k.rejectReason ?? ''}。请重新提交资料，审核通过后即可开卡。`
          : '提交身份资料后由平台审核，通常 1 个工作日内完成。也可以先选择其它卡产品。'}</p></div>`,
    onSubmit: async () => {
      if (pending) return;
      closeIssue?.();
      openKycSheet();
    },
  });
}

/** Modal shown when the wallet can't cover a new card; offers a top-up for the difference. */
function insufficientFundsDialog({ currency, need, fee, cardAmount, onDeposit }) {
  const available = walletBalance(currency).available;
  const short = Math.max(0, need - available);
  const canDeposit = state.me.features.deposits;
  openSheet({
    title: '钱包余额不足',
    submitLabel: canDeposit ? `去充值 ${money(short, currency)}` : '知道了',
    body: html`<div class="form">
      <div class="banner warn small">${raw(icons.alert)}<div class="grow">开卡需要从钱包扣除${cardAmount ? '卡内额度和' : ''}开卡费，当前 ${currency} 余额不够。</div></div>
      <div class="fee-box small">
        ${cardAmount ? html`<div class="row between"><span>卡内额度</span><b>${money(cardAmount, currency)}</b></div>` : ''}
        <div class="row between"><span>开卡费</span><b>${fee ? money(fee, currency) : '免费'}</b></div>
        <div class="row between"><span>合计需要</span><b>${money(need, currency)}</b></div>
        <div class="row between"><span>钱包可用</span><b>${money(available, currency)}</b></div>
        <div class="row between"><span>还差</span><b class="bad-text">${money(short, currency)}</b></div>
      </div>
      ${canDeposit ? '' : html`<p class="small muted">请联系客服为钱包充值。</p>`}</div>`,
    onSubmit: canDeposit ? async () => {
      onDeposit?.();
      openDepositSheet({ currency, amount: short });
    } : async () => {},
  });
}

const walletBalance = (cur) => state.me.balances.find((b) => b.currency === cur) ?? { currency: cur, available: 0, held: 0, reserved: 0 };

function openIssueSheet() {
  if (!state.me.user.emailVerified) return toast('请先验证邮箱', 'error');
  if (!canIssue()) return toast('持卡人状态异常，暂时无法开卡，请联系客服', 'error');
  // Regular and single-use cards are counted separately (max 0 = unlimited).
  const quota = state.me.cardQuota;
  const full = (k) => Boolean(quota?.[k]?.max && quota[k].used >= quota[k].max);
  if (full('regular') && full('singleUse')) {
    return toast(`卡片数量已达上限（普通卡 ${quota.regular.max} 张、一次性卡 ${quota.singleUse.max} 张），请先注销不用的卡`, 'error');
  }
  const walletOk = state.me.features.walletCards;
  let pricing = null;
  let coupon = null;
  openSheet({
    title: '申请虚拟卡',
    submitLabel: '立即开卡',
    body: html`<div class="form">
      <div class="field" data-products-field><span>卡产品</span><div class="products" data-products><div class="skeleton sk-tile"></div></div></div>
      <label class="field"><span>卡片名称</span><input class="input" name="nickname" maxlength="40" placeholder="如：订阅服务、广告投放"></label>
      <div class="field"><span>资金模式</span>
        <div class="segmented">
          <label><input type="radio" name="fundingMode" value="PREFUNDED" checked><div class="seg"><b>预存额度</b><small>从钱包划入固定额度</small></div></label>
          <label><input type="radio" name="fundingMode" value="WALLET" ${walletOk ? '' : 'disabled'}><div class="seg"><b>钱包扣款</b><small>${walletOk ? '每笔实时从钱包扣' : '当前渠道未开通'}</small></div></label>
        </div>
      </div>
      <div class="fields-2">
        <label class="field"><span>币种</span><select class="input" name="currency">${(state.me.currencies?.card ?? CURRENCIES).map((c) => html`<option>${c}</option>`)}</select></label>
        <label class="field"><span data-amount-label>卡内额度</span><input class="input" name="amount" inputmode="decimal" placeholder="100.00"></label>
      </div>
      <label class="field"><span>单笔限额 <small class="muted" data-pertx-hint>（可选）</small></span><input class="input" name="perTx" inputmode="decimal" placeholder="不填则不限"></label>
      <label class="check" data-su><input type="checkbox" name="singleUse"> <span data-su-text>一次性卡（成功消费一次后失效）</span></label>
      <p class="small muted" data-range-hint hidden></p>
      <div class="field"><span>开卡券 <small class="muted">（可选）</small></span>
        <div class="row"><input class="input mono grow" name="coupon" maxlength="40" placeholder="输入券码" autocomplete="off"><button type="button" class="btn" data-coupon-apply>使用</button></div>
        <p class="small" data-coupon-msg hidden></p></div>
      <div class="fee-box small" data-fees></div>
      <p class="small muted" data-avail></p>
      <p class="small muted" data-quota hidden></p>
    </div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const renderFees = () => {
        if (!pricing) return;
        const cur = form.currency.value;
        const pid = form.productId?.value;
        const product = pricing.products.find((p) => p.id === pid);
        const fx = pricing.fx;
        const fxBps = product ? product.fxBps : fx.defaultBps;
        const byCur = product?.fxOwn ? [] : Object.entries(fx.byCurrency);
        // WALLET cards need the product's channel to support real-time authorization.
        const walletHere = product ? product.walletCards : walletOk;
        const w = form.querySelector('input[name=fundingMode][value=WALLET]');
        w.disabled = !walletHere;
        w.closest('label').querySelector('small').textContent = walletHere ? '每笔实时从钱包扣' : '该产品的渠道未开通';
        if (!walletHere && w.checked) { form.querySelector('input[name=fundingMode][value=PREFUNDED]').checked = true; form.dispatchEvent(new Event('change')); }
        // Card type: the product may offer only one kind; single-use also needs the channel to support it.
        const kinds = product ?? pricing.defaults;
        const su = form.singleUse;
        if (!kinds.singleUse) su.checked = false;
        if (!kinds.regular && kinds.singleUse) su.checked = true;
        su.disabled = !kinds.singleUse || !kinds.regular;
        $('[data-su-text]', dlg).textContent = !kinds.singleUse ? '一次性卡（该产品暂不支持）'
          : !kinds.regular ? '一次性卡（该产品只开一次性卡，成功消费一次后失效）' : '一次性卡（成功消费一次后失效）';
        const r = kinds.ranges[su.checked ? 'singleUse' : 'regular'];
        const hint = $('[data-range-hint]', dlg);
        hint.hidden = !(r.min || r.max);
        hint.textContent = `${su.checked ? '一次性卡' : '普通卡'}额度：${[r.min ? `最低 ${money(r.min, cur)}` : '', r.max ? `最高 ${money(r.max, cur)}` : ''].filter(Boolean).join('，')}`;
        // Issue fee and card count depend on the card type.
        const fee = su.checked ? (product ? product.singleUseIssueFee : pricing.defaultSingleUseIssueFee) : (product ? product.issueFee : pricing.defaultIssueFee);
        const off = coupon && !couponStale() ? coupon.discount : 0;
        $('[data-fees]', dlg).innerHTML = String(html`
          <div class="row between"><span>${su.checked ? '一次性卡开卡费' : '开卡费'}</span><b>${off ? html`<s class="muted">${money(fee, cur)}</s> ` : ''}${fee - off ? money(fee - off, cur) : '免费'}</b></div>
          ${off ? html`<div class="row between"><span>开卡券 ${coupon.code}</span><b class="pos">-${money(off, cur)}</b></div>` : ''}`);
        $('[data-fees]', dlg).insertAdjacentHTML('beforeend', String(html`
          <div class="row between"><span>外币消费换汇费</span><b>${fxBps ? bps(fxBps) : '免费'}${byCur.length ? html`<small class="muted">（${byCur.map(([k, v]) => `${k} ${bps(v)}`).join('，')}）</small>` : ''}</b></div>`));
        if (coupon && couponStale() && !coupon.checking) { coupon.checking = true; applyCoupon(true); }
        const q = quota?.[su.checked ? 'singleUse' : 'regular'];
        const qEl = $('[data-quota]', dlg);
        qEl.hidden = !q?.max;
        if (q?.max) {
          qEl.textContent = `已持有 ${q.used} / ${q.max} 张${su.checked ? '一次性卡' : '普通卡'}（已注销的不计）${q.used >= q.max ? '，已达上限' : ''}`;
          qEl.classList.toggle('bad-text', q.used >= q.max);
        }
      };
      // Coupon: checked against the card as configured; re-checked when currency, product or type change.
      const couponKey = () => [form.coupon.value.trim().toUpperCase(), form.currency.value, form.productId?.value ?? '', form.singleUse.checked ? 1 : 0].join('|');
      const couponStale = () => coupon?.key !== couponKey();
      const couponMsg = (text, tone) => {
        const el = $('[data-coupon-msg]', dlg);
        el.hidden = !text;
        el.textContent = text ?? '';
        el.className = `small ${tone === 'bad' ? 'bad-text' : 'muted'}`;
      };
      const applyCoupon = async (silent) => {
        const code = form.coupon.value.trim();
        if (!code) { coupon = null; couponMsg(''); return renderFees(); }
        const key = couponKey();
        try {
          const qs = new URLSearchParams({ code, currency: form.currency.value, ...(form.productId?.value ? { productId: form.productId.value } : {}), singleUse: form.singleUse.checked ? '1' : '0' });
          const r = await api('GET', `/coupons/check?${qs}`);
          if (key !== couponKey()) return;
          coupon = { ...r, key };
          couponMsg(`${r.name}：${r.discount ? `开卡费减 ${money(r.discount, form.currency.value)}` : '已使用（当前开卡费无需抵扣）'}${r.expiresAt ? `，${fmtDate(r.expiresAt, false)} 前有效` : ''}`);
        } catch (e) {
          coupon = null;
          couponMsg(silent ? `券码不适用于当前选择：${e.message}` : e.message, 'bad');
        }
        renderFees();
      };
      $('[data-coupon-apply]', dlg).addEventListener('click', () => applyCoupon(false));
      form.coupon.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCoupon(false); } });
      form.coupon.addEventListener('input', () => { if (coupon) { coupon = null; couponMsg(''); renderFees(); } });
      const loadPricing = async () => {
        const cur = form.currency.value;
        pricing = await api('GET', `/pricing?currency=${cur}`).catch(() => null);
        if (!pricing || form.currency.value !== cur) return;
        const prev = form.productId?.value;
        const box = $('[data-products]', dlg);
        if (!pricing.products.length) {
          $('[data-products-field]', dlg).classList.add('hidden');
        } else {
          box.innerHTML = String(html`${pricing.products.map((p, i) => html`<label class="product">
            <input type="radio" name="productId" value="${p.id}" ${(prev ? prev === p.id : i === 0) ? 'checked' : ''}>
            <div class="product-body"><div class="row between"><b>${p.name}${p.requireKyc ? html` <span class="pill info">需实名</span>` : ''}</b>${productFeePill(p, cur)}</div>
              <div class="small muted">${p.description ?? ''}${p.bin ? ` · BIN ${p.bin}` : ''}${p.fxBps ? ` · 换汇费 ${bps(p.fxBps)}` : ' · 免换汇费'}</div></div></label>`)}`);
        }
        renderFees();
      };
      form.currency.addEventListener('change', loadPricing);
      form.addEventListener('change', renderFees);
      loadPricing();
      const sync = () => {
        const wallet = form.fundingMode.value === 'WALLET';
        const cur = form.currency.value;
        $('[data-amount-label]', dlg).textContent = wallet ? '累计上限（可选）' : '卡内额度';
        form.amount.placeholder = wallet ? '不填则不限' : '100.00';
        $('[data-pertx-hint]', dlg).textContent = wallet ? '（必填）' : '（可选）';
        form.perTx.placeholder = wallet ? '50.00' : '不填则不限';
        $('[data-avail]', dlg).textContent = `钱包可用 ${money(walletBalance(cur).available, cur)}${wallet ? '，消费时实时扣款' : '，开卡时将划入卡内'}`;
      };
      form.addEventListener('change', sync);
      sync();
    },
    async onSubmit(form, dlg) {
      const currency = form.currency.value;
      const fundingMode = form.fundingMode.value;
      const amountRaw = form.amount.value.trim();
      const perTxRaw = form.perTx.value.trim();
      const amount = amountRaw ? toMinor(amountRaw, currency) : undefined;
      const perTransactionLimit = perTxRaw ? toMinor(perTxRaw, currency) : undefined;
      if (amount !== undefined && !(amount > 0)) throw new Error('请输入有效的额度');
      if (perTransactionLimit !== undefined && !(perTransactionLimit > 0)) throw new Error('请输入有效的单笔限额');
      if (fundingMode === 'PREFUNDED' && !amount) throw new Error('请填写卡内额度');
      if (fundingMode === 'WALLET' && !perTransactionLimit) throw new Error('钱包扣款模式需要设置单笔限额');
      const product = pricing?.products.find((p) => p.id === form.productId?.value);
      const kycBlock = () => {
        kycRequiredDialog(product?.name ?? '该卡产品', () => dlg.close());
        return new Error('');
      };
      if ((product ?? pricing?.defaults)?.requireKyc && state.me.kyc.status !== 'APPROVED') throw kycBlock();
      const kind = form.singleUse.checked ? 'singleUse' : 'regular';
      if (full(kind)) throw new Error(`${kind === 'singleUse' ? '一次性卡' : '普通卡'}已达上限（${quota[kind].max} 张），请先注销不用的卡`);
      const range = (product ?? pricing?.defaults)?.ranges[kind];
      const cardAmount = fundingMode === 'PREFUNDED' ? amount : (amount ?? perTransactionLimit);
      if (range && cardAmount < range.min) throw new Error(`额度不能低于 ${money(range.min, currency)}`);
      if (range?.max && cardAmount > range.max) throw new Error(`额度不能超过 ${money(range.max, currency)}`);
      // The wallet pays the issue fee, plus the card's balance for prefunded cards.
      const su = form.singleUse.checked;
      const couponCode = form.coupon.value.trim() || undefined;
      if (couponCode && (!coupon || coupon.key !== [couponCode.toUpperCase(), currency, form.productId?.value ?? '', su ? 1 : 0].join('|'))) throw new Error('请先点「使用」确认开卡券，或清空券码');
      const fee = ((su ? (product ? product.singleUseIssueFee : pricing?.defaultSingleUseIssueFee) : (product ? product.issueFee : pricing?.defaultIssueFee)) ?? 0) - (couponCode ? coupon.discount : 0);
      const need = (fundingMode === 'PREFUNDED' ? amount : 0) + fee;
      const shortfall = () => {
        insufficientFundsDialog({ currency, need, fee, cardAmount: fundingMode === 'PREFUNDED' ? amount : 0, onDeposit: () => dlg.close() });
        return new Error(''); // keep the sheet open, no inline message: the dialog explains
      };
      if (need > walletBalance(currency).available) throw shortfall();
      let card;
      try {
        card = await api('POST', '/cards', {
          idempotencyKey: crypto.randomUUID(), currency, fundingMode, amount, perTransactionLimit, productId: form.productId?.value || undefined,
          singleUse: su || undefined, nickname: form.nickname.value.trim() || undefined, couponCode,
        });
      } catch (e) {
        if (e.code === 'kyc_required') { await loadMe(); throw kycBlock(); }
        if (e.code !== 'insufficient_funds') throw e;
        await loadMe(); // balance changed elsewhere: show the current figure
        throw shortfall();
      }
      toast('开卡成功', 'success');
      await loadMe();
      go(`/cards/${card.id}`);
    },
  });
}

function openTopUpSheet(card) {
  const c = card.currency;
  openSheet({
    title: '充值到卡片',
    submitLabel: '确认充值',
    body: html`<div class="form">
      <label class="field"><span>充值金额（${c}）</span><input class="input" name="amount" inputmode="decimal" placeholder="50.00" autofocus></label>
      <p class="small muted">钱包可用 ${money(walletBalance(c).available, c)}</p></div>`,
    async onSubmit(form) {
      const amount = toMinor(form.amount.value, c);
      if (!(amount > 0)) throw new Error('请输入有效金额');
      await api('POST', `/cards/${card.id}/top-up`, { amount });
      toast(`已充值 ${money(amount, c)}`, 'success');
      await loadMe();
      rerender();
    },
  });
}

function depositFeeText(d, cur) {
  if (!d.rateBps && !d.fixedAmount) return '免费';
  return [d.rateBps ? bps(d.rateBps) : null, d.fixedAmount ? money(d.fixedAmount, cur) : null].filter(Boolean).join(' + ');
}
const calcFee = (amount, d) => (amount > 0 ? Math.min(amount, d.fixedAmount + Math.ceil((amount * d.rateBps) / 10_000)) : 0);
/** Mirrors FeeService.depositQuote: the smallest payment that credits `credit` after the fee. */
function depositGross(credit, d) {
  if (!(credit > 0) || (!d.fixedAmount && !d.rateBps) || d.rateBps >= 10_000) return credit;
  const net = (g) => g - calcFee(g, d);
  let g = Math.ceil(((credit + d.fixedAmount) * 10_000) / (10_000 - d.rateBps));
  while (net(g) < credit) g++;
  while (g > credit && net(g - 1) >= credit) g--;
  return g;
}
/** Wallet credit of an order (legacy orders have no fixed fee: show the gross). */
const creditOf = (o) => o.creditAmount ?? o.amount;

const DEPOSIT_STATUS = {
  CREATING: ['创建中', 'info'], PENDING: ['待支付', 'warn'], PAID: ['已到账', 'ok'], EXPIRED: ['已过期', ''], FAILED: ['失败', 'bad'],
};
const EPAY_LABEL = { alipay: '支付宝', wxpay: '微信支付', qqpay: 'QQ 钱包', bank: '云闪付', jdpay: '京东支付', paypal: 'PayPal' };
const isFiatPay = (m) => Boolean(m && m.startsWith('epay.'));
const PAY_METHOD = (m) => {
  if (!m) return '—';
  if (isFiatPay(m)) return EPAY_LABEL[m.slice(5)] ?? m.slice(5);
  const [coin, net] = m.split('.');
  const nets = { trc20: 'TRON (TRC20)', erc20: 'Ethereum (ERC20)', bep20: 'BSC (BEP20)', polygon: 'Polygon', solana: 'Solana', aptos: 'Aptos', xlayer: 'X Layer', arbitrum: 'Arbitrum One', base: 'Base', plasma: 'Plasma', ton: 'TON', trx: 'TRON', eth: 'Ethereum', bnb: 'BSC', gram: 'TON' };
  return `${coin.toUpperCase()} · ${nets[net] ?? net}`;
};
const coinOf = (m) => (isFiatPay(m) ? 'CNY' : m ? (['trx', 'eth', 'bnb', 'gram'].includes(m.split('.')[1]) ? m.split('.')[1].toUpperCase() : m.split('.')[0].toUpperCase()) : '');

/** CNY due for a wallet amount at an EPay-style rate (same rounding as the server). */
const payDue = (gross, cur, rate) => (Math.max(Math.round((gross / 10 ** fractionDigits(cur)) * Number(rate) * 100), 1) / 100).toFixed(2);

/** prefill ({ currency, amount }) is optional; called as a click handler it receives the event. */
async function openDepositSheet(prefill) {
  const pre = prefill && !(prefill instanceof Event) ? prefill : {};
  let opts;
  try { opts = await api('GET', '/deposits/options'); } catch (e) { return toast(e.message, 'error'); }
  if (!opts.available) return toast('充值暂未开放', 'error');
  if (!state.me.user.emailVerified) return toast('请先验证邮箱', 'error');
  const methods = opts.methods?.length ? opts.methods : [{ id: opts.gateway, label: opts.label, currencies: opts.currencies, minAmount: opts.minAmount, maxAmount: opts.maxAmount }];
  let pricing = null;
  const method0 = methods.find((m) => m.currencies.includes(pre.currency)) ?? methods[0];
  openSheet({
    title: '钱包充值',
    submitLabel: '下一步',
    body: html`<div class="form">
      ${methods.length > 1 ? html`<div class="field"><span>支付方式</span><div class="segmented">${methods.map((m) => html`<label><input type="radio" name="method" value="${m.id}" ${m.id === method0.id ? 'checked' : ''}><div class="seg"><b>${m.label}</b></div></label>`)}</div></div>`
        : html`<div class="banner info small">${raw(icons.wallet)}<div class="grow">${methods[0].label}</div></div>`}
      <div class="fields-2">
        <label class="field"><span>到账币种</span><select class="input" name="currency"></select></label>
        <label class="field"><span>到账金额</span><input class="input" name="amount" inputmode="decimal" placeholder="100.00" autofocus></label>
      </div>
      <p class="small muted" data-range></p>
      <div class="fee-box small" data-fees></div>
      <p class="small muted" data-hint></p></div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const method = () => methods.find((m) => m.id === (form.method?.value ?? method0.id)) ?? method0;
      const render = () => {
        const m = method();
        const cur = form.currency.value;
        $('[data-range]', dlg).textContent = `到账金额 ${money(m.minAmount, cur)} – ${money(m.maxAmount, cur)}，手续费另计`;
        $('[data-hint]', dlg).textContent = m.pay
          ? `下单后跳转到${m.label}付款，按人民币支付（1 ${cur} = ${m.pay.rates[cur]} CNY），付款成功后自动入账。`
          : '下单后按页面显示的金额和地址转账，到账后自动入账。';
        if (!pricing) return;
        const credit = toMinor(form.amount.value, cur);
        const gross = depositGross(credit, pricing.deposit);
        const rate = m.pay?.rates?.[cur];
        $('[data-fees]', dlg).innerHTML = String(html`
          <div class="row between"><span>到账金额</span><b>${credit > 0 ? money(credit, cur) : '—'}</b></div>
          <div class="row between"><span>手续费（${depositFeeText(pricing.deposit, cur)}）</span><b>${credit > 0 ? money(gross - credit, cur) : '—'}</b></div>
          <div class="row between"><span>需支付</span><b>${credit > 0 ? (rate ? `¥${payDue(gross, cur, rate)}` : money(gross, cur)) : '—'}</b></div>`);
      };
      const load = async () => {
        pricing = await api('GET', `/pricing?currency=${form.currency.value}`).catch(() => null);
        render();
      };
      const fillCurrencies = (want) => {
        const m = method();
        form.currency.innerHTML = String(html`${m.currencies.map((c) => html`<option>${c}</option>`)}`);
        form.currency.value = m.currencies.includes(want) ? want : m.currencies[0];
      };
      fillCurrencies(pre.currency);
      const cur0 = form.currency.value;
      if (pre.amount > 0 && pre.currency === cur0) {
        const a = Math.max(pre.amount, method().minAmount);
        form.amount.value = (a / 10 ** fractionDigits(cur0)).toFixed(fractionDigits(cur0));
      }
      form.querySelectorAll('input[name=method]').forEach((r) => r.addEventListener('change', () => {
        const before = form.currency.value;
        fillCurrencies(before);
        if (form.currency.value !== before) load(); else render();
      }));
      form.currency.addEventListener('change', load);
      form.amount.addEventListener('input', render);
      load();
    },
    async onSubmit(form) {
      const m = methods.find((x) => x.id === (form.method?.value ?? method0.id)) ?? method0;
      const currency = form.currency.value;
      const amount = toMinor(form.amount.value, currency);
      if (!(amount > 0)) throw new Error('请输入有效金额');
      if (amount < m.minAmount || amount > m.maxAmount) throw new Error(`到账金额需在 ${money(m.minAmount, currency)} – ${money(m.maxAmount, currency)} 之间`);
      const order = await api('POST', '/deposits', { currency, amount, ...(m.id ? { method: m.id } : {}) });
      // Cashier-style gateways: go straight to the payment page; the order page stays reachable from the records.
      if (order.payUrl && !order.payAddress && order.gateway === 'epay') { location.href = order.payUrl; return; }
      go(`/deposits/${order.id}`);
    },
  });
}

async function depositsPage(root, _p, stale) {
  const [list, me] = await Promise.all([api('GET', '/deposits'), loadMe()]);
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>充值记录</h1><p class="sub muted small">钱包充值订单</p></div>
      ${me.features.deposits ? html`<button class="btn primary" data-deposit>${raw(icons.plus)}充值</button>` : ''}</div>
    <div class="panel">${list.items.length
      ? html`<div class="list">${list.items.map((o) => html`<a class="list-item" href="#/deposits/${o.id}">
          <div class="ico">${raw(icons.wallet)}</div>
          <div class="grow"><div class="title">${money(creditOf(o), o.currency)}</div><div class="sub">${fmtDate(o.createdAt)} · ${PAY_METHOD(o.payMethod)}</div></div>
          ${pill(DEPOSIT_STATUS[o.status] ?? [o.status, ''])}</a>`)}</div>`
      : html`<div class="empty">${raw(icons.wallet)}<h3>还没有充值记录</h3></div>`}</div>`);
  $('[data-deposit]', root)?.addEventListener('click', openDepositSheet);
}

async function depositPage(root, [id], stale) {
  const o = await api('GET', `/deposits/${id}`);
  if (stale()) return;
  const pending = o.status === 'PENDING';
  const coin = coinOf(o.payMethod);
  const fiat = isFiatPay(o.payMethod);
  root.innerHTML = String(html`
    <div class="page-head"><div><a href="#/deposits" class="small">← 充值记录</a><h1>充值 ${money(creditOf(o), o.currency)}</h1>
      <p class="sub muted small">订单号 <span class="mono">${o.id.slice(0, 8)}</span> · ${fmtDate(o.createdAt)}</p></div>
      ${pill(DEPOSIT_STATUS[o.status] ?? [o.status, ''])}</div>
    <div class="stack narrow">
      ${pending && fiat ? html`<div class="panel panel-pad pay-box">
        <div class="pay-amount"><span class="muted small">需支付</span><b class="mono">¥${o.payAmount ?? '—'}</b></div>
        <p class="small muted">支付方式：<b>${PAY_METHOD(o.payMethod)}</b></p>
        ${o.payQr ? html`<div class="qr"><img src="${o.payQr}" alt="付款二维码" width="180" height="180"></div><p class="small muted center">请用${PAY_METHOD(o.payMethod)}扫码付款</p>` : ''}
        <p class="small center" data-countdown></p>
        ${o.payUrl ? html`<a class="btn primary block lg" href="${o.payUrl}">前往${PAY_METHOD(o.payMethod)}付款</a>` : ''}
        <p class="small muted center">付款成功后通常几秒内到账，本页会自动刷新。</p>
      </div>` : ''}
      ${pending && !fiat ? html`<div class="panel panel-pad pay-box">
        <div class="pay-amount"><span class="muted small">请转账</span><b class="mono">${o.payAmount ?? '—'} ${coin}</b>
          <button class="btn ghost icon" data-copy="${o.payAmount ?? ''}" aria-label="复制金额">${raw(icons.copy)}</button></div>
        <p class="small muted">网络：<b>${PAY_METHOD(o.payMethod)}</b>。请务必按<b>完全一致</b>的金额转账，否则无法自动到账。</p>
        ${o.payQr ? html`<div class="qr"><img src="${o.payQr}" alt="收款地址二维码" width="180" height="180"></div>` : ''}
        <div class="secret-key"><span class="mono addr">${o.payAddress ?? ''}</span>
          <button class="btn ghost icon" data-copy="${o.payAddress ?? ''}" aria-label="复制地址">${raw(icons.copy)}</button></div>
        <p class="small center" data-countdown></p>
        ${o.payUrl ? html`<a class="btn primary block lg" href="${o.payUrl}" target="_blank" rel="noopener noreferrer">前往收银台支付</a>` : ''}
        ${o.gateway === 'mock' ? html`<button class="btn block" data-sim>${raw(icons.check)}模拟到账（开发）</button>` : ''}
        <p class="small muted center">付款后通常 1–3 分钟到账，本页会自动刷新。</p>
      </div>` : ''}
      ${o.status === 'PAID' ? html`<div class="panel empty">${raw(icons.check)}<h3>已到账</h3><p class="small">${fmtDate(o.paidAt)}</p>
        <p class="mt"><a class="btn" href="#/">返回总览</a></p></div>` : ''}
      ${o.status === 'EXPIRED' ? html`<div class="panel empty">${raw(icons.alert)}<h3>订单已过期</h3><p class="small">${fiat ? '如果你已经付款，请联系客服并提供订单号和付款记录。' : '如果你已经转账，请联系客服并提供交易哈希。'}</p>
        <p class="mt"><button class="btn primary" data-deposit>重新充值</button></p></div>` : ''}
      ${o.status === 'FAILED' ? html`<div class="panel empty">${raw(icons.alert)}<h3>下单失败</h3><p class="small">${o.failureReason ?? ''}</p>
        <p class="mt"><button class="btn primary" data-deposit>重新充值</button></p></div>` : ''}
      <div class="panel panel-pad"><dl class="kv">
        <div><dt>${o.fee !== null ? '到账金额' : '充值金额'}</dt><dd>${money(creditOf(o), o.currency)}</dd></div>
        ${o.fee !== null ? html`<div><dt>手续费</dt><dd>${o.fee ? money(o.fee, o.currency) : '免费'}</dd></div><div><dt>支付金额</dt><dd>${money(o.amount, o.currency)}</dd></div>` : ''}
        <div><dt>支付方式</dt><dd>${PAY_METHOD(o.payMethod)}</dd></div>
        ${o.payAmount ? html`<div><dt>应付</dt><dd class="mono">${o.payAmount} ${coin}</dd></div>` : ''}
        ${o.txId ? html`<div><dt>${fiat ? '支付单号' : '交易哈希'}</dt><dd class="mono addr">${o.txId}</dd></div>` : ''}
        ${o.expiresAt && pending ? html`<div><dt>有效期至</dt><dd>${fmtDate(o.expiresAt)}</dd></div>` : ''}
      </dl></div>
    </div>`);
  $$('[data-copy]', root).forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); toast('已复制', 'success', 1500); } catch { toast('复制失败，请手动选择', 'error'); }
  }));
  $$('[data-deposit]', root).forEach((b) => b.addEventListener('click', openDepositSheet));
  const sim = $('[data-sim]', root);
  sim?.addEventListener('click', () => withBusy(sim, async () => {
    await api('POST', `/dev/deposits/${o.id}/simulate-paid`);
    toast('已到账', 'success');
    await loadMe();
    rerender();
  }));
  if (!pending) return;
  const cd = $('[data-countdown]', root);
  const tick = () => {
    const left = Math.max(0, Math.floor((new Date(o.expiresAt).getTime() - Date.now()) / 1000));
    cd.textContent = o.expiresAt ? `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '';
  };
  tick();
  const timer = setInterval(() => (stale() ? clearInterval(timer) : tick()), 1000);
  const poll = async () => {
    if (stale()) return;
    try {
      const now = await api('GET', `/deposits/${o.id}`);
      if (stale()) return;
      if (now.status !== 'PENDING') {
        if (now.status === 'PAID') { toast(`充值 ${money(creditOf(now), now.currency)} 已到账`, 'success'); await loadMe(); }
        return rerender();
      }
    } catch { /* keep polling */ }
    setTimeout(poll, 4000);
  };
  setTimeout(poll, 4000);
}

const COUNTRIES = [['CN', '中国大陆'], ['HK', '中国香港'], ['MO', '中国澳门'], ['TW', '中国台湾'], ['US', '美国'], ['GB', '英国'], ['SG', '新加坡'], ['AU', '澳大利亚'], ['CA', '加拿大'], ['DE', '德国'], ['JP', '日本']];

const ID_TYPES = [['PASSPORT', '护照'], ['ID_CARD', '身份证'], ['DRIVERS_LICENSE', '驾照']];
const DOCS = { ID_FRONT: '证件正面（护照为个人信息页）', ID_BACK: '证件背面', SELFIE: '手持证件自拍', PROOF_OF_ADDRESS: '地址证明（可选）' };

/**
 * Photos are re-encoded in the browser (max 1600px JPEG): smaller uploads, and EXIF data such as GPS
 * location is dropped. The server still checks the bytes.
 */
async function encodeImage(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) throw new Error('请上传图片（JPG/PNG）');
  if (file.size > 20 * 1024 * 1024) throw new Error('图片不能超过 20MB');
  const bmp = await createImageBitmap(file).catch(() => { throw new Error('无法读取图片，请换一张 JPG/PNG'); });
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { data: btoa(bin), preview: URL.createObjectURL(blob) };
}

function openKycSheet() {
  const today = new Date().toISOString().slice(0, 10);
  const files = {};
  const country = (name) => html`<select class="input" name="${name}">${COUNTRIES.map(([v, l]) => html`<option value="${v}">${l}</option>`)}</select>`;
  openSheet({
    title: '实名认证',
    submitLabel: '提交审核',
    body: html`<div class="form">
      <p class="small muted">实名通过后，新开的卡为实名卡；已开的不记名卡不受影响。资料由平台审核并加密保存，仅提供给发卡机构用于身份核验。</p>
      <h3 class="form-section">基本信息</h3>
      <p class="small muted">姓名需使用英文，与证件上的拼写一致。</p>
      <div class="fields-2">
        <label class="field"><span>名 First name</span><input class="input" name="firstName" autocomplete="given-name" required placeholder="San"></label>
        <label class="field"><span>姓 Last name</span><input class="input" name="lastName" autocomplete="family-name" required placeholder="Zhang"></label>
      </div>
      <div class="fields-2">
        <label class="field"><span>出生日期</span><input class="input" type="date" name="dob" required max="${today}"></label>
        <label class="field"><span>国籍</span>${country('nationality')}</label>
      </div>
      <label class="field"><span>手机号（可选）</span><input class="input" type="tel" name="mobile" autocomplete="tel" placeholder="+1 555 0100"></label>
      <h3 class="form-section">居住地址</h3>
      <label class="field"><span>地址</span><input class="input" name="line1" autocomplete="address-line1" required placeholder="街道、门牌号"></label>
      <div class="fields-2">
        <label class="field"><span>城市</span><input class="input" name="city" autocomplete="address-level2" required></label>
        <label class="field"><span>州/省</span><select class="input" name="stateSelect" autocomplete="address-level1" hidden></select><input class="input" name="stateText" autocomplete="address-level1" maxlength="100" placeholder="选填，没有可不填"></label>
      </div>
      <div class="fields-2">
        <label class="field"><span>邮编</span><input class="input" name="postcode" autocomplete="postal-code" required></label>
        <label class="field"><span>国家/地区</span>${country('country')}</label>
      </div>
      <h3 class="form-section">身份证件</h3>
      <div class="fields-2">
        <label class="field"><span>证件类型</span><select class="input" name="idType">${ID_TYPES.map(([v, l]) => html`<option value="${v}">${l}</option>`)}</select></label>
        <label class="field"><span>签发国家/地区</span>${country('idCountry')}</label>
      </div>
      <div class="fields-2">
        <label class="field"><span>证件号码</span><input class="input mono" name="idNumber" required autocomplete="off"></label>
        <label class="field"><span>有效期至</span><input class="input" type="date" name="idExpiry" required min="${today}"></label>
      </div>
      <div class="doc-grid">${Object.entries(DOCS).map(([k, label]) => html`
        <label class="doc-slot" data-doc="${k}">
          <input type="file" accept="image/*" name="doc_${k}" class="sr-only">
          <span class="doc-preview">${raw(icons.plus)}</span>
          <span class="doc-label small">${label}</span>
        </label>`)}</div>
      <p class="small muted">请确保四角完整、文字清晰、无反光；自拍需露出面部和证件。</p>
      <label class="check"><input type="checkbox" name="consent"> 我确认以上信息真实，并同意平台及发卡机构对我的身份信息进行核验及制裁名单筛查</label>
    </div>`,
    onOpen(dlg) {
      const form = dlg.querySelector('form');
      // State: picked from a list for the countries the server sends one for (US, CA); typed elsewhere.
      let states = {};
      const syncState = () => {
        const list = states[form.country.value];
        form.stateSelect.hidden = !list;
        form.stateText.hidden = Boolean(list);
        form.stateSelect.innerHTML = list ? String(html`<option value="">请选择</option>${list.map((s) => html`<option value="${s.code}">${s.zh} · ${s.name} (${s.code})</option>`)}`) : '';
        form.stateText.placeholder = form.country.value === 'AU' ? '如 NSW、VIC、QLD' : '选填，没有可不填';
      };
      form.country.addEventListener('change', syncState);
      api('GET', '/regions').then((r) => { states = r.states; syncState(); }).catch(() => {});
      const syncBack = () => { $('[data-doc="ID_BACK"]', dlg).hidden = form.idType.value === 'PASSPORT'; };
      form.idType.addEventListener('change', syncBack);
      syncBack();
      $$('[data-doc] input', dlg).forEach((input) => input.addEventListener('change', async () => {
        const slot = input.closest('[data-doc]');
        const kind = slot.dataset.doc;
        const file = input.files?.[0];
        if (!file) return;
        slot.classList.add('busy');
        try {
          const enc = await encodeImage(file);
          if (files[kind]) URL.revokeObjectURL(files[kind].preview);
          files[kind] = enc;
          const img = document.createElement('img');
          img.src = enc.preview;
          img.alt = DOCS[kind];
          $('.doc-preview', slot).replaceChildren(img);
          slot.classList.add('filled');
        } catch (e) {
          toast(e.message, 'error');
        } finally {
          slot.classList.remove('busy');
          input.value = '';
        }
      }));
      dlg.addEventListener('close', () => Object.values(files).forEach((f) => URL.revokeObjectURL(f.preview)));
    },
    async onSubmit(form) {
      const v = (n) => form[n].value.trim();
      for (const n of ['firstName', 'lastName', 'dob', 'line1', 'city', 'postcode', 'idNumber', 'idExpiry']) if (!v(n)) throw new Error('请填写所有必填项');
      const stateValue = form.stateSelect.hidden ? v('stateText') : form.stateSelect.value;
      if (!form.stateSelect.hidden && !stateValue) throw new Error('请选择州/省');
      if (!/^[A-Za-z][A-Za-z .'-]*$/.test(v('firstName')) || !/^[A-Za-z][A-Za-z .'-]*$/.test(v('lastName'))) throw new Error('姓名请使用英文字母');
      const idType = form.idType.value;
      const needed = idType === 'PASSPORT' ? ['ID_FRONT', 'SELFIE'] : ['ID_FRONT', 'ID_BACK', 'SELFIE'];
      const missing = needed.filter((k) => !files[k]);
      if (missing.length) throw new Error(`请上传：${missing.map((k) => DOCS[k]).join('、')}`);
      if (!form.consent.checked) throw new Error('请勾选同意身份核验');
      const kinds = [...needed, ...(files.PROOF_OF_ADDRESS ? ['PROOF_OF_ADDRESS'] : [])];
      await api('POST', '/kyc', {
        mobileNumber: v('mobile') || undefined,
        name: { firstName: v('firstName'), lastName: v('lastName') }, dateOfBirth: v('dob'), nationality: form.nationality.value,
        address: { line1: v('line1'), city: v('city'), state: stateValue || undefined, postcode: v('postcode'), country: form.country.value },
        identification: { type: idType, number: v('idNumber'), country: form.idCountry.value, expiryDate: v('idExpiry') },
        documents: kinds.map((kind) => ({ kind, data: files[kind].data })),
        screeningConsent: true,
      });
      toast('已提交，等待审核', 'success');
      await loadMe();
      rerender();
    },
  });
}

// =====================================================================
// auth
// =====================================================================
const AUTH_TEXT = {
  login: ['欢迎回来', '登录以管理你的虚拟卡', '登录'],
  register: ['创建账户', '注册并验证邮箱后即可开卡', '注册'],
  forgot: ['找回密码', '输入注册邮箱，我们会发送重置链接', '发送重置链接'],
  reset: ['设置新密码', '设置后所有设备将退出登录', '确认修改'],
};

// =====================================================================
// landing page (signed-out visitors at /)
// =====================================================================
const BIZ_SCENES = [
  [icons.bolt, '广告投放', '每个广告账户一张卡，预算即额度。投放结束一键冻结，余额退回钱包，不怕超支。'],
  [icons.plane, '差旅出行', '机票、酒店、打车给出差员工单独开卡，按行程设额度，回来不用垫钱报销。'],
  [icons.code, '软件与云服务', '团队 SaaS、云服务器、域名按部门分卡，每笔订阅归属清楚，到期不续直接注销。'],
  [icons.bag, '采购付款', '给负责采购的同事开预存卡，额度用完即止，供应商扣款一目了然。'],
  [icons.users, '员工备用金', '替代员工垫付和报销：按人开卡、按月充值，消费明细实时可查。'],
  [icons.file, '项目独立核算', '每个项目一张卡、一个备注，账目天然分开，月底对账不用再翻聊天记录。'],
];
const BIZ_POINTS = [
  [icons.card, '按人、按用途开卡', '一个账户开多张卡，卡片备注写清用途和使用人'],
  [icons.shield, '额度与限额', '预存额度用完即止；钱包扣款卡可设单笔和累计上限'],
  [icons.list, '实时交易明细', '每笔授权、扣款、退款实时入账，按卡查看明细'],
  [icons.snow, '随时冻结注销', '员工离职或项目结束，一键冻结；注销后未用额度自动退回'],
];
const LIFE_SCENES = [
  [icons.plane, '出境旅行', '订酒店、租车、买景点门票，开一张旅行专用卡，花多少充多少。', 'travel'],
  [icons.play, '软件订阅', '流媒体、音乐、AI 工具、开发者服务……每个订阅一张卡，想停就冻结，不被自动续费。', 'sub'],
  [icons.bag, '海外网购', '在海外商城下单，不用把常用银行卡交给陌生网站。', 'shop'],
  [icons.gift, '游戏与应用内购', '给充值单独设额度，花多少心里有数。', 'game'],
];
const STEPS = [
  ['注册账户', '邮箱注册，验证后即可使用'],
  ['钱包充值', '用站点开放的支付方式充值到钱包'],
  ['开卡消费', '选择币种和额度，秒级开出虚拟卡'],
];
const FAQ = [
  ['开卡需要实名吗？', '未实名也可以开不记名卡；上传证件完成实名认证后，新开的卡为实名卡。部分卡产品要求先实名。'],
  ['支持哪些币种？', '开卡和充值币种以站点开放的为准，开卡时可以选择。外币消费按费率说明收取换汇费。'],
  ['卡里没用完的钱怎么办？', '预存卡注销后，未使用的额度会自动退回钱包，可以继续用来开新卡。'],
  ['卡号安全吗？', '完整卡号和 CVV 需要二次验证后才显示；一次性卡用过即失效，适合在不熟悉的网站付款。'],
];

function renderLanding() {
  const cards = [
    { id: 'a1b2c3', fundingMode: 'PREFUNDED', status: 'ACTIVE', nickname: '广告投放 · 市场部', maskedPan: '4000****8817' },
    { id: 'zz9', fundingMode: 'WALLET', status: 'ACTIVE', nickname: '差旅 · 王经理', maskedPan: '4000****2031' },
    { id: 'k7', fundingMode: 'PREFUNDED', status: 'ACTIVE', nickname: '视频会员订阅', maskedPan: '4000****4242' },
  ];
  const scene = ([icon, title, text, tone]) => html`<article class="lp-scene ${tone ?? ''}"><span class="lp-ico">${raw(icon)}</span><h3>${title}</h3><p>${text}</p></article>`;
  app.innerHTML = String(html`
    <div class="lp">
      <header class="lp-nav">
        <div class="lp-wrap row between">
          ${brand}
          <nav class="lp-links">
            <button type="button" data-go="biz">企业用卡</button>
            <button type="button" data-go="life">个人用卡</button>
            <button type="button" data-go="faq">常见问题</button>
          </nav>
          <div class="row"><a class="btn ghost" href="#/login">登录</a><a class="btn primary" href="#/register">免费注册</a></div>
        </div>
      </header>

      <section class="lp-hero">
        <div class="lp-glow" aria-hidden="true"></div>
        <div class="lp-wrap lp-hero-grid">
          <div class="lp-hero-text">
            <span class="lp-kicker">${raw(icons.bolt)}虚拟卡 · 秒级开通</span>
            <h1>一张卡一个用途，<br><span class="lp-grad">每笔支出都清清楚楚</span></h1>
            <p class="lp-lead">企业给员工发业务卡，个人用来旅行、订阅和网购。按用途开卡、按额度控制，随时冻结、注销后余额自动退回。</p>
            <div class="row wrap">
              <a class="btn primary lg" href="#/register">立即开卡</a>
              <button class="btn lg" type="button" data-go="biz">了解企业方案</button>
            </div>
            <ul class="lp-proof">
              <li>${raw(icons.bolt)}秒级开卡</li>
              <li>${raw(icons.shield)}额度可控</li>
              <li>${raw(icons.snow)}一键冻结</li>
              <li>${raw(icons.wallet)}多币种钱包</li>
            </ul>
          </div>
          <div class="lp-stack" aria-hidden="true">
            ${cards.map((c, i) => html`<div class="lp-float f${i}">${vcard(c)}</div>`)}
            <div class="lp-toast t0">${raw(icons.check)}<div><b>扣款成功</b><small>Google Ads · -$320.00</small></div></div>
            <div class="lp-toast t1">${raw(icons.snow)}<div><b>卡片已冻结</b><small>项目结束，余额已退回</small></div></div>
          </div>
        </div>
      </section>

      <section class="lp-section" id="lp-biz">
        <div class="lp-wrap">
          <div class="lp-head"><span class="lp-tag biz">用途一 · 企业</span><h2>给员工发业务卡，告别垫付和报销</h2>
            <p>公司统一充值，按员工、按项目开卡。谁花的、花在哪、还剩多少，后台一眼看清。</p></div>
          <div class="lp-grid">${BIZ_SCENES.map((s) => scene([...s, 'biz']))}</div>
          <div class="lp-band">
            ${BIZ_POINTS.map(([icon, t, d]) => html`<div class="lp-point"><span class="lp-ico sm">${raw(icon)}</span><div><b>${t}</b><p>${d}</p></div></div>`)}
          </div>
        </div>
      </section>

      <section class="lp-section alt" id="lp-life">
        <div class="lp-wrap">
          <div class="lp-head"><span class="lp-tag life">用途二 · 个人</span><h2>旅行、订阅、网购，一个用途一张卡</h2>
            <p>不用把常用银行卡交给每一个网站。按需开卡、按需充值，不想要了就注销。</p></div>
          <div class="lp-grid four">${LIFE_SCENES.map(scene)}</div>
          <div class="lp-callout">
            <span class="lp-ico">${raw(icons.lock)}</span>
            <div class="grow"><b>一次性卡：用一次就失效</b><p>试用订阅、在不熟悉的网站付款时用一次性卡，扣完款卡就作废，不怕被盗刷、被偷偷续费。</p></div>
            <a class="btn primary" href="#/register">开一张试试</a>
          </div>
        </div>
      </section>

      <section class="lp-section">
        <div class="lp-wrap">
          <div class="lp-head center"><h2>三步开始用卡</h2></div>
          <ol class="lp-steps">${STEPS.map(([t, d], i) => html`<li><span class="lp-num">${i + 1}</span><b>${t}</b><p>${d}</p></li>`)}</ol>
        </div>
      </section>

      <section class="lp-section alt" id="lp-faq">
        <div class="lp-wrap lp-narrow">
          <div class="lp-head center"><h2>常见问题</h2></div>
          ${FAQ.map(([q, a]) => html`<details class="lp-faq"><summary>${q}</summary><p>${a}</p></details>`)}
        </div>
      </section>

      <section class="lp-cta">
        <div class="lp-wrap center">
          <h2>现在开出你的第一张虚拟卡</h2>
          <p>注册只要一分钟，开卡只要几秒钟。</p>
          <div class="row wrap center-row"><a class="btn lg light" href="#/register">免费注册</a><a class="btn lg ghost-light" href="#/login">已有账户，去登录</a></div>
        </div>
      </section>

      <footer class="lp-foot"><div class="lp-wrap row between wrap"><span>© ${site.name}</span><span class="row"><a href="#/login">登录</a><a href="#/register">注册</a></span></div></footer>
    </div>`);
  document.title = `${site.name} · 虚拟卡`;
  $$('[data-go]', app).forEach((b) => b.addEventListener('click', () => $(`#lp-${b.dataset.go}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })));
  // Sections fade in as they scroll into view.
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
  }), { threshold: 0.12 }) : null;
  $$('.lp-scene, .lp-point, .lp-steps li, .lp-callout, .lp-faq', app).forEach((el, i) => {
    el.style.setProperty('--d', `${(i % 6) * 60}ms`);
    if (io) { el.classList.add('reveal'); io.observe(el); }
  });
}

function renderAuth(mode, query = new URLSearchParams()) {
  const login = mode === 'login';
  const [title, subtitle, submit] = AUTH_TEXT[mode];
  const token = query.get('token');
  const demo = [{ id: 'a1b2c3', fundingMode: 'PREFUNDED', status: 'ACTIVE', nickname: '订阅服务', maskedPan: '4000****4242' },
    { id: 'zz9', fundingMode: 'WALLET', status: 'ACTIVE', nickname: '广告投放', maskedPan: '4000****8817' }];
  app.innerHTML = String(html`
    <div class="auth">
      <section class="auth-hero">
        ${brand}
        <div>
          <h1>一张卡管好所有线上支出</h1>
          <p>即开即用的虚拟卡，按用途分卡、按额度管控，随时冻结与注销。</p>
          <div class="hero-cards" aria-hidden="true">${demo.map((c) => vcard(c))}</div>
          <div class="hero-points">
            <div>${raw(icons.bolt)}秒级开卡，即刻用于线上消费</div>
            <div>${raw(icons.shield)}单笔限额、商户类型管控、一次性卡</div>
            <div>${raw(icons.snow)}一键冻结 / 注销，未用额度自动退回</div>
          </div>
        </div>
        <p class="small">© ${site.name}</p>
      </section>
      <section class="auth-form">
        <form class="auth-box form" novalidate>
          <div><h2>${title}</h2><p class="muted small">${subtitle}</p></div>
          ${mode === 'reset' && !token ? html`<div class="banner danger small">${raw(icons.alert)}<div class="grow">链接无效，请重新申请重置密码</div></div>` : ''}
          ${mode !== 'reset' ? html`<label class="field"><span>邮箱</span><input class="input" type="email" name="email" autocomplete="email" required placeholder="you@example.com"></label>` : ''}
          ${mode !== 'forgot' ? html`<label class="field"><span class="row between">${mode === 'reset' ? '新密码' : '密码'}${login ? html`<a class="small" href="#/forgot">忘记密码？</a>` : ''}</span>
            <input class="input" type="password" name="password" autocomplete="${login ? 'current-password' : 'new-password'}" required placeholder="${login ? '' : '至少 8 位，包含字母和数字'}"></label>` : ''}
          <p class="form-error" data-error></p>
          <div class="banner info small hidden" data-sent>${raw(icons.mail)}<div class="grow">如果该邮箱已注册，你将收到一封重置密码邮件，链接 1 小时内有效。</div></div>
          <button class="btn primary lg block" type="submit">${submit}</button>
          <p class="switch">${login ? html`还没有账户？<a href="#/register">立即注册</a>` : mode === 'register' ? html`已有账户？<a href="#/login">去登录</a>` : html`<a href="#/login">返回登录</a>`}</p>
        </form>
      </section>
    </div>`);
  const form = $('form', app);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('[type=submit]', form);
    const err = $('[data-error]', form);
    err.textContent = '';
    const email = form.email?.value.trim();
    const password = form.password?.value;
    if (mode !== 'reset' && !email) return (err.textContent = '请输入邮箱');
    if (mode !== 'forgot' && !password) return (err.textContent = '请输入密码');
    btn.classList.add('loading');
    try {
      if (mode === 'forgot') {
        await api('POST', '/auth/forgot', { email });
        $('[data-sent]', form).classList.remove('hidden');
        return;
      }
      if (mode === 'reset') {
        await api('POST', '/auth/reset', { token, password });
        toast('密码已修改，其他设备已退出登录', 'success');
      } else {
        await api('POST', login ? '/auth/login' : '/auth/register', { email, password });
      }
      await loadMe();
      app.innerHTML = '';
      if (mode === 'register') toast('注册成功，验证邮件已发送到你的邮箱', 'success');
      go('/');
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.classList.remove('loading');
    }
  });
}

async function renderVerifyEmail(token) {
  app.innerHTML = String(html`<div class="center-page"><div class="panel panel-pad center-box" data-box><div class="spinner"></div><p class="muted">正在验证邮箱…</p></div></div>`);
  const box = $('[data-box]', app);
  try {
    if (!token) throw new Error('链接无效');
    await api('POST', '/auth/verify-email', { token });
    await loadMe();
    box.innerHTML = String(html`<div class="big-ico ok">${raw(icons.check)}</div><h2>邮箱验证成功</h2><p class="muted">现在可以申请虚拟卡了。</p>
      <a class="btn primary lg block" href="#/">${state.me ? '进入我的账户' : '去登录'}</a>`);
  } catch (e) {
    box.innerHTML = String(html`<div class="big-ico bad">${raw(icons.alert)}</div><h2>验证失败</h2><p class="muted">${e.message}</p>
      <a class="btn lg block" href="#/">返回</a>`);
  }
}

// =====================================================================
// boot
// =====================================================================
(async () => {
  try {
    await loadMe();
  } catch (e) {
    toast(e.message, 'error');
  }
  route();
})();
