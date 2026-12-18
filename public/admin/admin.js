// Admin console. Same session as the web app; every /admin/api call is checked server-side for role=admin.
// Money and pricing changes ask for a second factor (withStepUp) and are written to the audit log.

import {
  $, $$, api, adminApi, html, raw, icons, money, toMinor, fmtDate, toast, openSheet, confirmSheet, withBusy, withStepUp,
  hashRoute, setDevMail, CURRENCIES, fractionDigits, brandHtml, site,
} from '../assets/lib.js';

const state = { me: null };
const app = document.getElementById('app');
let renderSeq = 0;

const routes = [
  [/^\/?$/, overviewPage, 'home'],
  [/^\/users$/, usersPage, 'users'],
  [/^\/users\/([0-9a-f-]{36})$/, userDetailPage, 'users'],
  [/^\/kyc$/, kycPage, 'kyc'],
  [/^\/kyc\/([0-9a-f-]{36})$/, kycDetailPage, 'kyc'],
  [/^\/cards$/, cardsPage, 'cards'],
  [/^\/transactions$/, transactionsPage, 'tx'],
  [/^\/channels$/, channelsPage, 'channels'],
  [/^\/pricing$/, pricingPage, 'pricing'],
  [/^\/coupons$/, couponsPage, 'coupons'],
  [/^\/deposits$/, depositsPage, 'deposits'],
  [/^\/settings$/, settingsPage, 'settings'],
  [/^\/emails$/, emailsPage, 'emails'],
  [/^\/audit$/, auditPage, 'audit'],
];
const NAV = [
  ['home', '/', '概览', icons.grid],
  ['users', '/users', '用户', icons.users],
  ['kyc', '/kyc?status=PENDING', '实名审核', icons.shield],
  ['cards', '/cards', '卡片', icons.card],
  ['tx', '/transactions', '交易核查', icons.alert],
  ['deposits', '/deposits', '充值订单', icons.wallet],
  ['channels', '/channels', '渠道管理', icons.bolt],
  ['pricing', '/pricing', '产品与费率', icons.tag],
  ['coupons', '/coupons', '优惠券', icons.gift],
  ['settings', '/settings', '系统设置', icons.settings],
  ['emails', '/emails', '邮件', icons.mail],
  ['audit', '/audit', '审计日志', icons.file],
];

const go = (p) => { if (location.hash.replace(/^#/, '') === p) route(); else location.hash = p; };
const rerender = () => route();
const q = () => hashRoute().query;
const withQuery = (path, params) => {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null)).toString();
  return s ? `${path}?${s}` : path;
};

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
  if (!state.me) return renderLogin();
  if (state.me.user.role !== 'admin') return renderForbidden();
  const { path } = hashRoute();
  const match = routes.map(([re, page, nav]) => [path.match(re), page, nav]).find(([m]) => m);
  if (!match) return go('/');
  const [m, page, nav] = match;
  ensureShell(nav);
  const content = $('#content');
  content.innerHTML = String(html`<div class="stack"><div class="skeleton sk-title"></div><div class="skeleton sk-list"></div></div>`);
  try {
    await page(content, m.slice(1), () => seq !== renderSeq);
  } catch (e) {
    if (seq !== renderSeq) return;
    content.innerHTML = String(html`<div class="panel empty">${raw(icons.alert)}<h3>加载失败</h3><p>${e.message}</p></div>`);
  }
}
window.addEventListener('hashchange', route);
window.addEventListener('auth:required', () => { state.me = null; app.innerHTML = ''; route(); });

// =====================================================================
// shell
// =====================================================================
let brand = brandHtml(icons.settings, ' 管理后台');

function ensureShell(active) {
  if (!$('#content')) {
    app.innerHTML = String(html`
      <div class="shell admin">
        <aside class="sidebar">
          ${brand}
          ${NAV.map(([k, href, label, icon]) => html`<a class="nav-link" data-nav="${k}" href="#${href}">${raw(icon)}<span>${label}</span></a>`)}
          <div class="sidebar-foot stack">
            <div><div class="email" data-email></div><div data-elevated></div></div>
            <a class="btn ghost sm" href="/">${raw(icons.back)}返回用户端</a>
            <button class="btn ghost sm" data-logout>${raw(icons.logout)}退出登录</button>
          </div>
        </aside>
        <div class="main">
          <header class="topbar">${brand}<button class="btn ghost icon" data-logout aria-label="退出登录">${raw(icons.logout)}</button></header>
          <main class="content" id="content"></main>
        </div>
        <nav class="tabbar" aria-label="主导航">
          ${NAV.map(([k, href, label, icon]) => html`<a class="tab" data-nav="${k}" href="#${href}">${raw(icon)}<span>${label}</span></a>`)}
        </nav>
      </div>`);
    $$('[data-logout]').forEach((b) => b.addEventListener('click', logout));
  }
  $('[data-email]').textContent = state.me.user.email;
  const el = state.me.elevatedUntil;
  $('[data-elevated]').innerHTML = el && new Date(el) > new Date()
    ? String(html`<span class="elevated">${raw(icons.shield)}已验证，至 ${new Date(el).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>`) : '';
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === active));
}

async function logout() {
  await api('POST', '/auth/logout').catch(() => {});
  state.me = null;
  app.innerHTML = '';
  route();
}

/** Runs an admin write; asks for step-up when needed and refreshes the "verified" badge. */
async function guarded(fn, reason = '此操作涉及资金或费率，需要二次验证') {
  const r = await withStepUp(fn, reason);
  await loadMe();
  return r;
}

// =====================================================================
// helpers
// =====================================================================
const pill = ([label, tone]) => html`<span class="pill ${tone}">${label}</span>`;
const bps = (n) => `${+(n / 100).toFixed(2)}%`;
const COMMISSION_KIND = { issue: '开卡费', deposit: '充值手续费', fx: '换汇费' };
const ICON_TYPE = { 'image/png': 'PNG', 'image/jpeg': 'JPG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'image/x-icon': 'ICO', 'image/svg+xml': 'SVG' };
const KIND = { ISSUE: '开卡费', ISSUE_SINGLE_USE: '一次性卡开卡费', DEPOSIT: '充值手续费', FX: '换汇费' };
const isIssueKind = (k) => k === 'ISSUE' || k === 'ISSUE_SINGLE_USE';
const CARD_STATUS = {
  ACTIVE: ['正常', 'ok'], INACTIVE: ['已冻结', 'info'], CREATING: ['开通中', 'warn'], PENDING: ['开通中', 'warn'],
  CLOSED: ['已注销', ''], EXPIRED: ['已过期', ''], FAILED: ['失败', 'bad'], BLOCKED: ['已锁定', 'bad'], LOST: ['挂失', 'bad'], STOLEN: ['挂失', 'bad'], UNKNOWN: ['未知', ''],
};
const TX_STATUS = { PENDING: ['处理中', 'warn'], CLEARED: ['已入账', 'ok'], REVERSED: ['已撤销', ''], EXPIRED: ['已过期', ''], DECLINED: ['已拒绝', 'bad'], REFUNDED: ['已退款', 'info'] };
const LEDGER = {
  DEPOSIT: '充值', CARD_RESERVE: '划入卡片', CARD_RELEASE: '卡片退回', CARD_SPEND: '卡片消费', AUTH_HOLD: '授权冻结', AUTH_RELEASE: '冻结释放',
  CAPTURE: '扣款', REFUND: '退款', FEE: '手续费', FEE_REFUND: '手续费退回', ADJUSTMENT: '人工调整', COMMISSION: '推广佣金',
};
const MAIL = { verify_email: '邮箱验证', reset_password: '重置密码', step_up: '安全验证码', password_changed: '密码已修改', smtp_test: '测试邮件' };
const STATUS_MAIL = { LOGGED: ['仅记录', 'info'], SENT: ['已发送', 'ok'], FAILED: ['失败', 'bad'] };

const table = (head, rows, empty = '暂无数据') => html`<div class="table-wrap"><table class="table">
  <thead><tr>${head.map((h) => (Array.isArray(h) ? html`<th class="${h[1]}">${h[0]}</th>` : html`<th>${h}</th>`))}</tr></thead>
  <tbody>${rows.length ? rows : html`<tr><td colspan="${head.length}" class="muted empty-cell">${empty}</td></tr>`}</tbody></table></div>`;

function pager(total, limit, offset, path, params) {
  if (total <= limit) return '';
  const prev = Math.max(0, offset - limit);
  return html`<div class="pager small"><span class="muted">共 ${total} 条，第 ${offset + 1}–${Math.min(total, offset + limit)} 条</span>
    <div class="row">${offset > 0 ? html`<a class="btn sm" href="#${withQuery(path, { ...params, offset: prev })}">上一页</a>` : ''}
    ${offset + limit < total ? html`<a class="btn sm" href="#${withQuery(path, { ...params, offset: offset + limit })}">下一页</a>` : ''}</div></div>`;
}

function bindRowLinks(root) {
  $$('tr[data-href]', root).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('button,a')) go(tr.dataset.href); }));
}

/** Small text prompt; resolves the trimmed value or null. */
function promptSheet({ title, label, placeholder = '', submitLabel = '确定', danger = false, message }) {
  return new Promise((resolve) => {
    let value = null;
    const dlg = openSheet({
      title, submitLabel, danger,
      body: html`<div class="form">${message ? html`<p class="muted small">${message}</p>` : ''}
        <label class="field"><span>${label}</span><input class="input" name="v" placeholder="${placeholder}" maxlength="200" autofocus></label></div>`,
      async onSubmit(form) {
        const v = form.v.value.trim();
        if (v.length < 2) throw new Error('请填写原因（至少 2 个字）');
        value = v;
      },
    });
    dlg.addEventListener('close', () => resolve(value));
  });
}

// =====================================================================
// pages
// =====================================================================
async function overviewPage(root, _p, stale) {
  const o = await adminApi('GET', '/overview');
  if (stale()) return;
  const cards = Object.values(o.cards).reduce((a, b) => a + b, 0);
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>概览</h1><p class="sub muted small">平台运行情况</p></div></div>
    <div class="stats">
      <a class="panel stat" href="#/users"><span class="k">用户</span><span class="v">${o.users}</span><span class="s">注册账户</span></a>
      <a class="panel stat" href="#/cards?status=ACTIVE"><span class="k">正常卡片</span><span class="v">${o.cards.ACTIVE ?? 0}</span><span class="s">共 ${cards} 张</span></a>
      <a class="panel stat" href="#/cards?status=INACTIVE"><span class="k">冻结卡片</span><span class="v">${o.cards.INACTIVE ?? 0}</span><span class="s">用户或后台冻结</span></a>
      <a class="panel stat" href="#/kyc?status=PENDING"><span class="k">待审实名</span><span class="v ${o.kycPending ? 'warn-text' : ''}">${o.kycPending}</span><span class="s">用户提交的证件</span></a>
      <a class="panel stat" href="#/transactions"><span class="k">待核查交易</span><span class="v ${o.reviewCount ? 'warn-text' : ''}">${o.reviewCount}</span><span class="s">需人工处理</span></a>
    </div>
    <div class="section-title"><h2>用户资金（平台负债）</h2></div>
    <div class="panel">${table(['币种', ['可用', 'num'], ['卡内预存', 'num'], ['授权冻结', 'num'], ['钱包数', 'num']],
      o.wallets.map((w) => html`<tr><td><b>${w.currency}</b></td><td class="num">${money(w.available, w.currency)}</td><td class="num">${money(w.reserved, w.currency)}</td>
        <td class="num">${money(w.held, w.currency)}</td><td class="num">${w.users}</td></tr>`))}</div>
    <div class="section-title"><h2>手续费收入</h2><a class="small" href="#/pricing">调整费率</a></div>
    <div class="panel">${table(['币种', '类型', ['金额', 'num']],
      o.feeRevenue.map((r) => html`<tr><td><b>${r.currency}</b></td><td>${KIND[r.kind.toUpperCase()] ?? r.kind}</td><td class="num">${money(r.amount, r.currency)}</td></tr>`), '暂无手续费收入')}</div>
    ${o.commissionPaid?.length ? html`<div class="section-title"><h2>已付分佣</h2><span class="small muted">从手续费中返给上级的部分</span></div>
    <div class="panel">${table(['币种', ['金额', 'num']], o.commissionPaid.map((r) => html`<tr><td><b>${r.currency}</b></td><td class="num">${money(r.amount, r.currency)}</td></tr>`))}</div>` : ''}`);
}

async function usersPage(root, _p, stale) {
  const query = q();
  const params = { q: query.get('q') ?? '', offset: Number(query.get('offset') ?? 0) };
  const limit = 30;
  const r = await adminApi('GET', withQuery('/users', { ...params, limit }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>用户</h1><p class="sub muted small">共 ${r.total} 个账户</p></div></div>
    <form class="filters" data-search><input class="input" name="q" value="${params.q}" placeholder="搜索邮箱"><button class="btn" type="submit">搜索</button></form>
    <div class="panel">${table(['邮箱', '角色', '邮箱验证', '验证器', '状态', '注册时间'],
      r.items.map((u) => html`<tr data-href="/users/${u.id}"><td><b>${u.email}</b></td><td>${u.role === 'admin' ? pill(['管理员', 'info']) : '用户'}</td>
        <td>${u.emailVerified ? pill(['已验证', 'ok']) : pill(['未验证', 'warn'])}</td><td>${u.totpEnabled ? '已开启' : '—'}</td>
        <td>${u.disabled ? pill(['已停用', 'bad']) : pill(['正常', 'ok'])}</td><td>${fmtDate(u.createdAt)}</td></tr>`))}
      ${pager(r.total, limit, params.offset, '/users', params)}</div>`);
  $('[data-search]', root).addEventListener('submit', (e) => { e.preventDefault(); go(withQuery('/users', { q: e.target.q.value.trim() })); });
  bindRowLinks(root);
}

async function userDetailPage(root, [id], stale) {
  const [d, products, settings] = await Promise.all([adminApi('GET', `/users/${id}`), adminApi('GET', '/products'), adminApi('GET', '/settings')]);
  if (stale()) return;
  const u = d.user;
  const productName = (pid) => products.items.find((p) => p.id === pid)?.name ?? '全部产品';
  const liveOf = (su) => d.cards.filter((c) => !TERMINAL.has(c.status) && Boolean(c.controls?.singleUse) === su).length;
  root.innerHTML = String(html`
    <a class="back" href="#/users">${raw(icons.back)}用户</a>
    <div class="page-head"><div><h1>${u.email}</h1><p class="sub row wrap">${u.role === 'admin' ? pill(['管理员', 'info']) : ''}${u.disabled ? pill(['已停用', 'bad']) : pill(['正常', 'ok'])}
      ${u.emailVerified ? pill(['邮箱已验证', 'ok']) : pill(['邮箱未验证', 'warn'])}</p></div>
      <div class="row wrap">
        <button class="btn" data-adjust>${raw(icons.wallet)}调整余额</button>
        ${u.id === state.me.user.id ? '' : u.disabled ? html`<button class="btn" data-enable>${raw(icons.play)}启用账户</button>` : html`<button class="btn danger" data-disable>${raw(icons.lock)}停用账户</button>`}
      </div></div>
    <div class="grid-2">
      <div class="panel panel-pad"><h2>资料</h2><dl class="kv">
        <div><dt>用户 ID</dt><dd class="mono small">${u.id}</dd></div>
        <div><dt>注册时间</dt><dd>${fmtDate(u.createdAt, false)}</dd></div>
        <div><dt>实名认证</dt><dd>${d.kyc[0] ? html`<a href="#/kyc/${d.kyc[0].id}">${pill(KYC[d.kyc[0].status])}</a> ${d.kyc[0].fullName}` : '未提交'}</dd></div>
        <div><dt>渠道持卡人</dt><dd>${d.cardholders.length ? d.cardholders.map((c) => html`<div>${holderText(c)}${c.status !== 'DELETED' ? html` <button class="btn ghost sm" data-holder-refresh="${c.id}" title="从渠道拉取最新状态">刷新</button>` : ''}</div>`) : '未开卡'}
          ${d.kyc[0]?.status === 'APPROVED' ? html`<button class="btn ghost sm" data-kyc-sync title="把已通过的实名资料重新提交给发卡渠道">重新提交到渠道</button>` : ''}</dd></div>
        <div><dt>二次验证</dt><dd>${[u.totpEnabled ? '身份验证器' : '', u.securityPasswordEnabled ? '二次密码' : '', '邮箱验证码'].filter(Boolean).join(' / ')}</dd></div>
        <div><dt>上级</dt><dd>${d.referral.referrer ? html`<a href="#/users/${d.referral.referrer.id}">${d.referral.referrer.email}</a> <small class="muted">${fmtDate(d.referral.referredAt, false)} 起</small>` : '无'}
          <button class="btn ghost sm" data-referral>修改</button></dd></div>
        <div><dt>分佣比例</dt><dd>${d.referral.commissionBps === null ? '不是分佣者' : bps(d.referral.commissionBps)} <small class="muted">下级 ${d.referral.referrals} 人${d.referral.earned.length ? ` · 累计佣金 ${d.referral.earned.map((e) => money(e.amount, e.currency)).join('、')}` : ''}</small></dd></div>
        <div><dt>普通卡上限</dt><dd>${limitText(u.maxCards ?? settings.cards.defaultMaxCards)} <small class="muted">${u.maxCards === null ? '（平台默认）' : '（单独设置）'} · 持有 ${liveOf(false)} 张</small>
          <button class="btn ghost sm" data-max-cards>修改</button></dd></div>
        <div><dt>一次性卡上限</dt><dd>${limitText(u.maxSingleUseCards ?? settings.cards.defaultMaxSingleUseCards)} <small class="muted">${u.maxSingleUseCards === null ? '（平台默认）' : '（单独设置）'} · 持有 ${liveOf(true)} 张</small></dd></div></dl></div>
      <div class="panel panel-pad"><h2>钱包</h2><dl class="kv">${d.balances.length ? d.balances.map((b) => html`
        <div><dt>${b.currency}</dt><dd>${money(b.available, b.currency)} <small class="muted">冻结 ${money(b.held, b.currency)} · 卡内 ${money(b.reserved, b.currency)}</small></dd></div>`) : html`<div><dt>—</dt><dd>暂无余额</dd></div>`}</dl></div>
    </div>
    ${d.referrals.length || d.commissions.length ? html`<div class="section-title"><h2>下级与佣金</h2><span class="small muted">下级 ${d.referral.referrals} 人</span></div>
    <div class="grid-2">
      <div class="panel">${table(['下级', '绑定时间', ['带来佣金', 'num']], d.referrals.map((r) => html`<tr><td><a href="#/users/${r.id}">${r.email}</a></td><td>${fmtDate(r.referredAt)}</td>
        <td class="num">${r.earned.length ? r.earned.map((e) => money(e.amount, e.currency)).join(' / ') : '—'}</td></tr>`), '暂无下级')}</div>
      <div class="panel">${table(['时间', '下级', '类型', ['手续费', 'num'], ['佣金', 'num']], d.commissions.map((c) => html`<tr><td>${fmtDate(c.createdAt)}</td><td class="small">${c.userEmail}</td>
        <td>${COMMISSION_KIND[c.kind] ?? c.kind}</td><td class="num">${money(c.feeAmount, c.currency)}</td><td class="num ${c.amount > 0 ? 'pos' : ''}">${money(c.amount, c.currency)}</td></tr>`), '暂无佣金')}</div>
    </div>` : ''}
    <div class="section-title"><h2>专属费率</h2><button class="btn sm" data-add-rule>${raw(icons.plus)}添加</button></div>
    <div class="panel">${table(['类型', '适用', ['固定', 'num'], ['比例', 'num'], ''],
      d.feeRules.map((r) => html`<tr><td>${KIND[r.kind]}</td><td>${isIssueKind(r.kind) ? productName(r.productId) : ''}${r.currency ? html` <span class="code-chip">${r.currency}</span>` : ''}</td>
        <td class="num">${r.fixedAmount && r.currency ? money(r.fixedAmount, r.currency) : '—'}</td><td class="num">${r.rateBps ? bps(r.rateBps) : '—'}</td>
        <td class="num"><button class="btn ghost sm danger" data-del-rule="${r.id}">删除</button></td></tr>`), '使用平台默认费率')}</div>
    <div class="section-title"><h2>卡片</h2><button class="btn sm" data-card-import title="把在渠道后台手动开的卡放进这个用户的账号">${raw(icons.plus)}导入渠道卡片</button></div>
    <div class="panel">${table(['卡片', '状态', '模式', ['额度', 'num'], ['开卡费', 'num'], '开卡时间', ''],
      d.cards.map((c) => html`<tr><td><b>${c.nickname || '—'}</b> <span class="muted mono small">${c.maskedPan ?? ''}</span></td><td>${pill(CARD_STATUS[c.status] ?? [c.status, ''])}</td>
        <td>${c.fundingMode === 'WALLET' ? '钱包扣款' : '预存额度'}</td><td class="num">${limitsCell(c)}</td>
        <td class="num">${c.issueFee ? money(c.issueFee, c.currency) : '—'}</td><td>${fmtDate(c.createdAt)}</td>
        <td class="num">${cardIsLive(c) ? html`<button class="btn ghost sm" data-limits="${c.id}">调整额度</button>` : ''}
          ${c.status === 'FAILED' ? html`<button class="btn ghost sm danger" data-card-delete="${c.id}">删除</button>` : ''}</td></tr>`))}</div>
    <div class="section-title"><h2>资金流水</h2><span class="small muted">最近 50 条</span></div>
    <div class="panel">${table(['时间', '类型', ['可用', 'num'], ['预存', 'num'], ['冻结', 'num'], '备注'],
      d.ledger.map((e) => html`<tr><td>${fmtDate(e.createdAt)}</td><td>${LEDGER[e.type] ?? e.type}</td>
        ${['availableDelta', 'reservedDelta', 'heldDelta'].map((k) => html`<td class="num ${e[k] > 0 ? 'pos' : ''}">${e[k] ? `${e[k] > 0 ? '+' : ''}${money(e[k], e.currency)}` : ''}</td>`)}
        <td class="wrap small muted">${e.note ?? ''}</td></tr>`))}</div>`);

  const done = (msg) => { toast(msg, 'success'); rerender(); };
  $('[data-adjust]', root).addEventListener('click', () => openSheet({
    title: '调整余额',
    submitLabel: '确认调整',
    body: html`<div class="form">
      <div class="banner warn small">${raw(icons.alert)}<div class="grow">人工调整会直接改变用户可用余额并记入审计日志。正数为加款，负数为扣款。</div></div>
      <div class="fields-2">
        <label class="field"><span>币种</span><select class="input" name="currency">${CURRENCIES.map((c) => html`<option>${c}</option>`)}</select></label>
        <label class="field"><span>金额（可为负）</span><input class="input" name="amount" inputmode="decimal" placeholder="10.00 或 -10.00"></label>
      </div>
      <label class="field"><span>原因</span><input class="input" name="reason" maxlength="200" placeholder="如：补偿、纠错"></label></div>`,
    async onSubmit(form) {
      const input = form.amount.value.trim();
      const neg = input.startsWith('-');
      const amount = toMinor(input.replace(/^[-+]/, ''), form.currency.value) * (neg ? -1 : 1);
      if (!amount) throw new Error('请输入有效金额');
      const r = await guarded(() => adminApi('POST', `/users/${id}/adjust`, { currency: form.currency.value, amount, reason: form.reason.value.trim() }));
      if (!r) throw new Error('需要完成二次验证');
      done(`已调整，当前可用 ${money(r.available, r.currency)}`);
    },
  }));
  const dis = $('[data-disable]', root);
  dis?.addEventListener('click', async () => {
    const reason = await promptSheet({ title: '停用账户', label: '停用原因', message: '停用后该用户会立即退出登录且无法再登录，卡片不受影响。', submitLabel: '确认停用', danger: true });
    if (!reason) return;
    try { await adminApi('POST', `/users/${id}/disable`, { reason }); done('账户已停用'); } catch (e) { toast(e.message, 'error'); }
  });
  const en = $('[data-enable]', root);
  en?.addEventListener('click', () => withBusy(en, async () => { await adminApi('POST', `/users/${id}/enable`); done('账户已启用'); }));
  // Import a card opened at the issuer directly: look it up (preview), then confirm the wallet deduction.
  $('[data-card-import]', root).addEventListener('click', async () => {
    const channels = (await adminApi('GET', '/channels')).items;
    openSheet({
      title: '导入渠道卡片',
      submitLabel: '查询卡片',
      body: html`<div class="form">
        <p class="muted small">把在渠道后台（如 Airwallex）手动开的卡放进这个用户的账号，按预存卡管理：卡上剩余额度从用户钱包扣除，之后可在平台查看、冻结、充值、注销（剩余额度退回钱包），交易也会同步进来。导入前的交易不同步、不收费。</p>
        <label class="field"><span>渠道</span><select class="input" name="channel">${channels.map((c) => html`<option value="${c.name}">${c.displayName} (${c.name})</option>`)}</select></label>
        <label class="field"><span>渠道卡片 ID</span><input class="input mono" name="providerCardId" required placeholder="Airwallex 的 card_id"></label>
        <label class="field"><span>卡片名称（可选）</span><input class="input" name="nickname" maxlength="60" placeholder="不填则用渠道里的名称"></label></div>`,
      async onSubmit(form) {
        const input = { channel: form.channel.value, providerCardId: form.providerCardId.value.trim(), nickname: form.nickname.value.trim() || undefined };
        if (!input.providerCardId) throw new Error('请填写渠道卡片 ID');
        const { preview: p } = await adminApi('POST', `/users/${id}/cards/import`, { ...input, preview: true });
        const short = p.walletAvailable < p.remaining;
        openSheet({
          title: '确认导入',
          submitLabel: `导入并扣除 ${money(p.remaining, p.currency)}`,
          body: html`<div class="form"><dl class="kv">
            <div><dt>卡片</dt><dd>${p.nickname || '—'} <span class="mono small">${p.maskedPan ?? ''}</span> ${pill(CARD_STATUS[p.status] ?? [p.status, ''])}</dd></div>
            <div><dt>总额度</dt><dd>${money(p.limit, p.currency)}${p.perTransactionLimit ? html` <small class="muted">单笔 ${money(p.perTransactionLimit, p.currency)}</small>` : ''}${p.singleUse ? ' · 一次性卡' : ''}</dd></div>
            <div><dt>导入前已用</dt><dd>${money(p.spentBefore, p.currency)} <small class="muted">视为平台外已结清，不从钱包扣</small></dd></div>
            <div><dt>从钱包扣除</dt><dd><b>${money(p.remaining, p.currency)}</b> <small class="muted">钱包可用 ${money(p.walletAvailable, p.currency)}</small></dd></div>
            <div><dt>持卡人</dt><dd>${p.newCardholder ? '平台上还没有，导入后归这个用户' : '该用户已有的持卡人'}</dd></div></dl>
            ${short ? html`<div class="banner danger small">${raw(icons.alert)}<div class="grow">用户钱包 ${p.currency} 可用余额不足，请先给用户充值或调整余额。</div></div>` : ''}</div>`,
          async onSubmit() {
            const r = await guarded(() => adminApi('POST', `/users/${id}/cards/import`, input), '导入卡片会从用户钱包扣款，需要二次验证');
            if (!r) throw new Error('需要完成二次验证');
            done(`已导入，从钱包扣除 ${money(r.preview.remaining, r.preview.currency)}`);
          },
        });
      },
    });
  });
  $('[data-add-rule]', root).addEventListener('click', () => openRuleSheet(products.items, { userId: id }));
  $('[data-referral]', root).addEventListener('click', () => openSheet({
    title: '推广分佣',
    submitLabel: '保存',
    body: html`<div class="form">
      <label class="field"><span>上级邮箱（留空 = 无上级）</span><input class="input" name="referrer" value="${d.referral.referrer?.email ?? ''}" placeholder="分佣者的登录邮箱"></label>
      <p class="small muted">改上级只影响之后产生的手续费，已发的佣金不变。用户第一次用带分佣者的开卡券开卡时会自动绑定上级，已有上级的不会被替换。</p>
      <label class="field"><span>该用户作为分佣者的比例（%，留空 = 不是分佣者）</span><input class="input" name="rate" inputmode="decimal" value="${d.referral.commissionBps === null ? '' : d.referral.commissionBps / 100}" placeholder="如 20"></label>
      <p class="small muted">下级每付一笔手续费（开卡费、充值手续费、换汇费），按这个比例立即返到该用户钱包；手续费退回时佣金一并扣回。</p></div>`,
    async onSubmit(form) {
      const v = form.rate.value.trim();
      const rate = v === '' ? null : Math.round(Number(v) * 100);
      if (rate !== null && !(Number.isInteger(rate) && rate >= 0 && rate <= 10_000)) throw new Error('比例需在 0–100 之间');
      const r = await guarded(() => adminApi('POST', `/users/${id}/referral`, { commissionBps: rate, referrerEmail: form.referrer.value.trim() || null }), '修改分佣设置需要二次验证');
      if (!r) throw new Error('需要完成二次验证');
      done('已保存');
    },
  }));
  bindLimits(root, d.cards);
  root.querySelectorAll('[data-card-delete]').forEach((b) => b.addEventListener('click', async () => {
    if (await deleteFailedCard(b.dataset.cardDelete)) rerender();
  }));
  $('[data-max-cards]', root).addEventListener('click', () => openSheet({
    title: '卡片数量上限',
    submitLabel: '保存',
    body: html`<div class="form">
      <p class="small muted">普通卡和一次性卡分开计数，已注销、失败的卡不计入。留空 = 使用平台默认，0 = 不限。</p>
      <div class="fields-2">
        <label class="field"><span>普通卡最多持有</span><input class="input" name="max" inputmode="numeric" value="${u.maxCards ?? ''}" placeholder="默认 ${limitText(settings.cards.defaultMaxCards)}"></label>
        <label class="field"><span>一次性卡最多持有</span><input class="input" name="maxSu" inputmode="numeric" value="${u.maxSingleUseCards ?? ''}" placeholder="默认 ${limitText(settings.cards.defaultMaxSingleUseCards)}"></label>
      </div></div>`,
    async onSubmit(form) {
      const read = (el) => {
        const v = el.value.trim();
        if (v === '') return null;
        const n = Number(v);
        if (!(Number.isInteger(n) && n >= 0)) throw new Error('请输入 0 或正整数，或留空使用默认');
        return n;
      };
      const body = { maxCards: read(form.max), maxSingleUseCards: read(form.maxSu) };
      const r = await guarded(() => adminApi('POST', `/users/${id}/max-cards`, body));
      if (!r) throw new Error('需要完成二次验证');
      done('已保存');
    },
  }));
  $$('[data-holder-refresh]', root).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    try {
      const r = await adminApi('POST', `/cardholders/${b.dataset.holderRefresh}/refresh`);
      toast(`${r.cardholder.provider}：${r.cardholder.type === 'INDIVIDUAL' ? '实名' : '不记名'} · ${r.cardholder.status}`, 'success');
      rerender();
    } catch (e) { toast(e.message, 'error'); }
  })));
  const sync = $('[data-kyc-sync]', root);
  sync?.addEventListener('click', () => withBusy(sync, async () => {
    const r = await adminApi('POST', `/users/${id}/kyc-sync`);
    syncToast(r.sync);
    rerender();
  }).catch((e) => toast(e.message, 'error')));
  bindRuleDelete(root);
}

// ---------- real-name review ----------
const KYC = { PENDING: ['待审核', 'warn'], APPROVED: ['已通过', 'ok'], REJECTED: ['已驳回', 'bad'], REVOKED: ['已撤销', ''] };
const ID_TYPE = { PASSPORT: '护照', ID_CARD: '身份证', DRIVERS_LICENSE: '驾照' };
const DOC_KIND = { ID_FRONT: '证件正面', ID_BACK: '证件背面', SELFIE: '手持证件自拍', PROOF_OF_ADDRESS: '地址证明' };
/** Channel cardholder policy: [label, help]. */
const HOLDER_POLICY = {
  AUTO: ['自动（未实名开 DELEGATE 不记名卡，实名后开 INDIVIDUAL 实名卡）', '未实名用户开不记名卡；平台实名通过后，身份同步到渠道（DELEGATE 升级为 INDIVIDUAL），之后新开实名卡。'],
  DELEGATE: ['只开 DELEGATE 不记名卡', '所有用户都开不记名卡，不需要实名，也不会把实名身份同步到这个渠道。'],
  INDIVIDUAL: ['只开 INDIVIDUAL 实名卡', '用户必须先通过平台实名认证才能在这个渠道开卡；持卡人用实名身份创建，还要通过发卡机构核验。'],
};
const holderText = (c) => html`<span class="code-chip">${c.provider}</span> ${c.type === 'INDIVIDUAL' ? '实名' : '不记名'}${c.type === 'DELEGATE' && c.upgradeRequestedAt ? '（升级审核中）' : ''} · ${c.status}${c.syncError ? html` <span class="small bad-text" title="${c.syncError}">同步失败</span>` : ''}`;
function syncToast(sync) {
  const failed = sync.filter((r) => r.error);
  if (!sync.length) toast('渠道上已是实名持卡人，没有需要重新提交的', 'info', 4000);
  else if (failed.length) toast(`${failed.length} 个渠道同步失败：${failed[0].error}`, 'error', 6000);
  else toast(`已同步到 ${sync.length} 个渠道，等待发卡机构审核`, 'success');
}

async function kycPage(root, _p, stale) {
  const query = q();
  const params = { q: query.get('q') ?? '', status: query.get('status') ?? '', offset: Number(query.get('offset') ?? 0) };
  const limit = 30;
  const r = await adminApi('GET', withQuery('/kyc', { ...params, limit }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>实名审核</h1><p class="sub muted small">共 ${r.total} 条。审核通过后，实名信息会同步到所有发卡渠道。</p></div></div>
    <form class="filters" data-search>
      <input class="input" name="q" value="${params.q}" placeholder="邮箱 / 姓名">
      <select class="input" name="status"><option value="">全部状态</option>${Object.entries(KYC).map(([k, [l]]) => html`<option value="${k}" ${params.status === k ? 'selected' : ''}>${l}</option>`)}</select>
      <button class="btn" type="submit">筛选</button></form>
    <div class="panel">${table(['提交时间', '用户', '姓名', '证件', '状态', '审核时间'],
      r.items.map((k) => html`<tr data-href="/kyc/${k.id}"><td>${fmtDate(k.createdAt)}</td><td>${k.userEmail}</td><td><b>${k.fullName}</b></td>
        <td>${ID_TYPE[k.idType] ?? k.idType} <span class="code-chip">${k.country}</span></td><td>${pill(KYC[k.status])}</td><td>${k.reviewedAt ? fmtDate(k.reviewedAt) : '—'}</td></tr>`), '没有符合条件的申请')}
      ${pager(r.total, limit, params.offset, '/kyc', params)}</div>`);
  $('[data-search]', root).addEventListener('submit', (e) => { e.preventDefault(); go(withQuery('/kyc', { q: e.target.q.value.trim(), status: e.target.status.value })); });
  bindRowLinks(root);
}

/** Object URLs of the review page's document images; released when the page is left. */
let docUrls = [];
const releaseDocUrls = () => { for (const u of docUrls) URL.revokeObjectURL(u); docUrls = []; };
window.addEventListener('hashchange', releaseDocUrls);

async function kycDetailPage(root, [id], stale) {
  const d = await adminApi('GET', `/kyc/${id}`);
  if (stale()) return;
  const { submission: k, identity: i, user: u } = d;
  const a = i.address;
  root.innerHTML = String(html`
    <a class="back" href="#/kyc?status=PENDING">${raw(icons.back)}实名审核</a>
    <div class="page-head"><div><h1>${k.fullName}</h1><p class="sub row wrap">${pill(KYC[k.status])}<a href="#/users/${u.id}">${u.email}</a>
      <span class="muted small">提交于 ${fmtDate(k.createdAt)}</span></p></div>
      ${k.status === 'PENDING' ? html`<div class="row wrap"><button class="btn danger" data-reject>驳回</button><button class="btn primary" data-approve>${raw(icons.check)}审核通过</button></div>` : ''}
      ${k.status === 'APPROVED' ? html`<div class="row wrap"><button class="btn" data-kyc-sync>${raw(icons.refresh)}重新提交到渠道</button><button class="btn danger" data-revoke>撤销实名</button></div>` : ''}</div>
    ${k.status === 'REJECTED' ? html`<div class="banner warn">${raw(icons.alert)}<div class="grow">已于 ${fmtDate(k.reviewedAt)} 驳回：${k.rejectReason}</div></div>` : ''}
    ${k.status === 'REVOKED' ? html`<div class="banner warn">${raw(icons.alert)}<div class="grow">已于 ${fmtDate(k.reviewedAt)} 撤销：${k.rejectReason}。用户需要重新提交资料。</div></div>` : ''}
    ${k.status === 'APPROVED' ? d.cardholders.filter((c) => c.syncError).map((c) => html`<div class="banner warn">${raw(icons.alert)}<div class="grow"><b>同步到 ${c.provider} 失败</b><div class="small wrap">${c.syncError}</div>
      <div class="small muted">资料有误（如邮编格式不对）时，可撤销实名让用户改正后重新提交。</div></div></div>`) : ''}
    <div class="grid-2">
      <div class="panel panel-pad"><h2>身份信息</h2><dl class="kv">
        <div><dt>姓名</dt><dd>${[i.name.firstName, i.name.middleName, i.name.lastName].filter(Boolean).join(' ')}</dd></div>
        <div><dt>出生日期</dt><dd>${i.dateOfBirth}</dd></div>
        <div><dt>国籍</dt><dd>${i.nationality}</dd></div>
        <div><dt>手机</dt><dd>${i.mobileNumber ?? '—'}</dd></div>
        <div><dt>地址</dt><dd class="wrap">${[a.line1, a.line2, a.city, a.state, a.postcode, a.country].filter(Boolean).join(', ')}</dd></div>
      </dl></div>
      <div class="panel panel-pad"><h2>证件</h2><dl class="kv">
        <div><dt>类型</dt><dd>${ID_TYPE[i.identification.type] ?? i.identification.type}</dd></div>
        <div><dt>号码</dt><dd class="mono">${i.identification.number}</dd></div>
        <div><dt>签发地</dt><dd>${i.identification.country}</dd></div>
        <div><dt>有效期至</dt><dd>${i.identification.expiryDate}</dd></div>
        <div><dt>渠道持卡人</dt><dd>${d.cardholders.length ? d.cardholders.map((c) => html`<div>${holderText(c)}</div>`) : '未开卡'}</dd></div>
      </dl></div>
    </div>
    <div class="section-title"><h2>证件照片</h2><span class="small muted">查看会记入审计日志</span></div>
    <div class="panel panel-pad"><div class="kyc-docs">${d.documents.map((doc) => html`
      <figure><button type="button" class="doc-preview" data-doc="${doc.id}" aria-label="放大 ${DOC_KIND[doc.kind] ?? doc.kind}"><span class="spinner"></span></button>
        <figcaption>${DOC_KIND[doc.kind] ?? doc.kind} · ${Math.round(doc.size / 1024)} KB</figcaption></figure>`)}</div></div>
    ${d.history.length ? html`<div class="section-title"><h2>历史提交</h2></div>
      <div class="panel">${table(['提交时间', '姓名', '状态', '备注'], d.history.map((h) => html`<tr data-href="/kyc/${h.id}"><td>${fmtDate(h.createdAt)}</td><td>${h.fullName}</td><td>${pill(KYC[h.status])}</td><td class="small muted">${h.rejectReason ?? ''}</td></tr>`))}</div>` : ''}`);
  bindRowLinks(root);

  // Images come from an authenticated endpoint, so they are loaded as blobs, never as public URLs.
  releaseDocUrls();
  for (const btn of $$('[data-doc]', root)) {
    fetch(`/admin/api/kyc/${id}/documents/${btn.dataset.doc}`, { credentials: 'same-origin' })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
      .then((blob) => {
        if (stale()) return;
        const url = URL.createObjectURL(blob);
        docUrls.push(url);
        const img = document.createElement('img');
        img.src = url;
        img.alt = btn.getAttribute('aria-label');
        btn.replaceChildren(img);
        btn.addEventListener('click', () => openSheet({ title: btn.closest('figure').querySelector('figcaption').textContent, body: html`<img class="zoom-img" src="${url}" alt="">` }));
      })
      .catch(() => { btn.textContent = '加载失败'; });
  }

  const resync = $('[data-kyc-sync]', root);
  resync?.addEventListener('click', () => withBusy(resync, async () => {
    const r = await adminApi('POST', `/users/${u.id}/kyc-sync`);
    syncToast(r.sync);
    rerender();
  }).catch((e) => toast(e.message, 'error')));
  const ap = $('[data-approve]', root);
  ap?.addEventListener('click', async () => {
    const ok = await confirmSheet({ title: '审核通过', message: `确认 ${k.fullName} 的身份信息与证件一致？通过后将同步到所有发卡渠道，之后新开的卡为实名卡。`, confirmLabel: '确认通过' });
    if (!ok) return;
    try {
      const r = await adminApi('POST', `/kyc/${id}/approve`);
      syncToast(r.sync);
      rerender();
    } catch (e) { toast(e.message, 'error'); }
  });
  $('[data-revoke]', root)?.addEventListener('click', async () => {
    const reason = await promptSheet({ title: '撤销实名', label: '撤销原因（用户可见）', placeholder: '如：邮编格式不正确，请修改地址后重新提交', submitLabel: '确认撤销', danger: true });
    if (!reason) return;
    const r = await guarded(() => adminApi('POST', `/kyc/${id}/revoke`, { reason }), '撤销实名需要二次验证').catch((e) => { toast(e.message, 'error'); return null; });
    if (r) { toast('已撤销，用户可重新提交实名资料', 'success'); rerender(); }
  });
  $('[data-reject]', root)?.addEventListener('click', async () => {
    const reason = await promptSheet({ title: '驳回实名申请', label: '驳回原因（用户可见）', placeholder: '如：证件照片模糊，请重新拍摄', submitLabel: '确认驳回', danger: true });
    if (!reason) return;
    try { await adminApi('POST', `/kyc/${id}/reject`, { reason }); toast('已驳回', 'success'); rerender(); } catch (e) { toast(e.message, 'error'); }
  });
}

const cardIsLive = (c) => Boolean(c.providerCardId) && ['ACTIVE', 'INACTIVE'].includes(c.status);
const limitOf = (c, interval) => c.controls?.limits?.find((l) => l.interval === interval)?.amount ?? null;
/** Card limits for tables: prefunded amount, or the wallet card's cap; per-transaction limit below. */
function limitsCell(c) {
  const all = limitOf(c, 'ALL_TIME');
  const per = limitOf(c, 'PER_TRANSACTION');
  const main = c.fundingMode === 'PREFUNDED' ? money(c.allocatedAmount, c.currency) : all !== null ? `上限 ${money(all, c.currency)}` : '不限总额';
  return html`${main}${per !== null ? html`<div class="small muted">单笔 ${money(per, c.currency)}</div>` : ''}`;
}
const toInput = (minor, cur) => (minor === null ? '' : (minor / 10 ** fractionDigits(cur)).toFixed(fractionDigits(cur)));

/** Delete a card that failed to issue, after confirming. Returns true when deleted. */
async function deleteFailedCard(id) {
  const yes = await confirmSheet({ title: '删除开卡失败的卡片', message: '这张卡没有在渠道开出来，开卡费和额度已退回用户钱包。删除后用户端和后台都不再显示，资金流水保留。', confirmLabel: '确认删除', danger: true });
  if (!yes) return false;
  try { await adminApi('POST', `/cards/${id}/delete`); toast('已删除', 'success'); return true; } catch (e) { toast(e.message, 'error'); return false; }
}

function bindLimits(root, cards) {
  root.querySelectorAll('[data-limits]').forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const c = cards.find((x) => x.id === b.dataset.limits);
    if (c) await openLimitsSheet(c);
  })));
}

/** Admin: change a live card's total and per-transaction limits (prefunded: moves money to / from the wallet). */
async function openLimitsSheet(c) {
  const prefunded = c.fundingMode === 'PREFUNDED';
  const remaining = await adminApi('GET', `/cards/${c.id}/limits`).catch(() => null);
  const allRemaining = remaining?.limits?.find((l) => l.interval === 'ALL_TIME')?.remaining;
  const used = prefunded && allRemaining !== undefined ? c.allocatedAmount - Math.min(allRemaining, c.allocatedAmount) : null;
  const cur = c.currency;
  openSheet({
    title: `调整额度 · ${c.nickname || c.maskedPan || '卡片'}`,
    submitLabel: '确认调整',
    body: html`<div class="form">
      <div class="banner warn small">${raw(icons.alert)}<div class="grow">${prefunded
        ? '预存额度卡：调高的差额从用户钱包可用余额划入卡内，调低的差额退回钱包。不受卡产品额度范围限制。'
        : '钱包扣款卡：只改上游限额，不动钱包余额。累计上限留空 = 不限，单笔限额必填。'}</div></div>
      <div class="small muted">当前：${limitsCell(c)}${used !== null ? html`<div>已消费 / 冻结 ${money(used, cur)}，卡内剩余 ${money(c.allocatedAmount - used, cur)}</div>` : ''}</div>
      <div class="fields-2">
        <label class="field"><span>${prefunded ? '卡内额度（总额）' : '累计上限（可留空）'}</span><input class="input" name="amount" inputmode="decimal" value="${toInput(prefunded ? c.allocatedAmount : limitOf(c, 'ALL_TIME'), cur)}" placeholder="${prefunded ? '' : '不限'}"></label>
        <label class="field"><span>单笔限额${prefunded ? '（可留空）' : ''}</span><input class="input" name="perTx" inputmode="decimal" value="${toInput(limitOf(c, 'PER_TRANSACTION'), cur)}" placeholder="${prefunded ? '不限' : ''}"></label>
      </div>
      <label class="field"><span>原因</span><input class="input" name="reason" maxlength="200" placeholder="如：客户申请提额"></label></div>`,
    async onSubmit(form) {
      const read = (el, label) => {
        const v = el.value.trim();
        if (!v) return null;
        const n = toMinor(v, cur);
        if (!(n > 0)) throw new Error(`请输入有效的${label}`);
        return n;
      };
      const amount = read(form.amount, '额度');
      const perTransactionLimit = read(form.perTx, '单笔限额');
      if (prefunded && amount === null) throw new Error('请填写卡内额度');
      if (!prefunded && perTransactionLimit === null) throw new Error('钱包扣款卡必须设置单笔限额');
      if (used !== null && amount < used) throw new Error(`卡内额度不能低于已消费 / 冻结的 ${money(used, cur)}`);
      if (form.reason.value.trim().length < 2) throw new Error('请填写原因');
      const r = await guarded(() => adminApi('POST', `/cards/${c.id}/limits`, { amount, perTransactionLimit, reason: form.reason.value.trim() }), '调整卡片额度需要二次验证');
      if (!r) throw new Error('需要完成二次验证');
      toast('额度已调整', 'success');
      rerender();
    },
  });
}

async function cardsPage(root, _p, stale) {
  const query = q();
  const params = { q: query.get('q') ?? '', status: query.get('status') ?? '', offset: Number(query.get('offset') ?? 0) };
  const limit = 30;
  const r = await adminApi('GET', withQuery('/cards', { ...params, limit }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>卡片</h1><p class="sub muted small">共 ${r.total} 张</p></div></div>
    <form class="filters" data-search>
      <input class="input" name="q" value="${params.q}" placeholder="邮箱 / 卡片名称 / 卡号后四位">
      <select class="input" name="status"><option value="">全部状态</option>${Object.entries(CARD_STATUS).filter(([k]) => !['PENDING', 'STOLEN', 'UNKNOWN'].includes(k)).map(([k, [l]]) => html`<option value="${k}" ${params.status === k ? 'selected' : ''}>${l}</option>`)}</select>
      <button class="btn" type="submit">筛选</button></form>
    <div class="panel">${table(['用户', '卡片', '状态', '模式', ['额度', 'num'], '开卡时间', ''],
      r.items.map((c) => html`<tr><td><a href="#/users/${c.userId}">${c.userEmail}</a></td>
        <td><b>${c.nickname || '—'}</b> <span class="muted mono small">${c.maskedPan ?? ''}</span></td><td>${pill(CARD_STATUS[c.status] ?? [c.status, ''])}${c.failureReason ? html`<div class="small muted wrap" title="${c.failureReason}">${c.failureReason.slice(0, 60)}</div>` : ''}</td>
        <td>${c.fundingMode === 'WALLET' ? '钱包扣款' : '预存额度'}</td><td class="num">${limitsCell(c)}</td>
        <td>${fmtDate(c.createdAt)}</td>
        <td class="num">${cardIsLive(c) ? html`<button class="btn ghost sm" data-limits="${c.id}">额度</button>` : ''}
          ${c.status === 'ACTIVE' ? html`<button class="btn ghost sm" data-act="freeze" data-id="${c.id}">冻结</button>` : ''}
          ${c.status === 'INACTIVE' ? html`<button class="btn ghost sm" data-act="unfreeze" data-id="${c.id}">解冻</button>` : ''}
          ${['ACTIVE', 'INACTIVE'].includes(c.status) ? html`<button class="btn ghost sm danger" data-act="close" data-id="${c.id}">注销</button>` : ''}
          ${c.status === 'FAILED' ? html`<button class="btn ghost sm danger" data-act="delete" data-id="${c.id}" title="${c.failureReason ?? ''}">删除</button>` : ''}</td></tr>`))}
      ${pager(r.total, limit, params.offset, '/cards', params)}</div>`);
  $('[data-search]', root).addEventListener('submit', (e) => { e.preventDefault(); go(withQuery('/cards', { q: e.target.q.value.trim(), status: e.target.status.value })); });
  bindLimits(root, r.items);
  $$('[data-act]', root).forEach((b) => b.addEventListener('click', async () => {
    const act = b.dataset.act;
    if (act === 'close' && !(await confirmSheet({ title: '注销卡片', message: '注销后不可恢复，预存额度会退回用户钱包。', confirmLabel: '确认注销', danger: true }))) return;
    if (act === 'delete') {
      if (await deleteFailedCard(b.dataset.id)) rerender();
      return;
    }
    withBusy(b, async () => {
      await adminApi('POST', `/cards/${b.dataset.id}/${act}`);
      toast({ freeze: '已冻结', unfreeze: '已解冻', close: '已注销', delete: '已删除' }[act], 'success');
      rerender();
    });
  }));
}

async function transactionsPage(root, _p, stale) {
  const query = q();
  const review = query.get('review') ?? '1';
  const params = { review, offset: Number(query.get('offset') ?? 0) };
  const limit = 50;
  const r = await adminApi('GET', withQuery('/transactions', { ...params, limit }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>交易</h1><p class="sub muted small">${review === '1' ? '需要人工核查的交易（透支、强制入账、异常事件等）' : '全部交易'}</p></div>
      <div class="segmented seg-filter">
        <label><input type="radio" name="f" value="1" ${review === '1' ? 'checked' : ''}><div class="seg"><b>待核查</b></div></label>
        <label><input type="radio" name="f" value="0" ${review === '0' ? 'checked' : ''}><div class="seg"><b>全部</b></div></label></div></div>
    <div class="panel">${table(['时间', '用户', '商户', ['金额', 'num'], ['手续费', 'num'], '状态', '备注', ''],
      r.items.map((t) => html`<tr><td>${fmtDate(t.updatedAt ?? t.createdAt)}</td><td><a href="#/users/${t.userId}">${t.userEmail}</a></td>
        <td>${t.merchant?.name ?? '—'}${t.merchantCurrency ? html` <span class="code-chip">${t.merchantCurrency}</span>` : ''}</td>
        <td class="num">${money(t.capturedAmount || t.authorizedAmount, t.currency)}</td><td class="num">${t.feeAmount ? money(t.feeAmount, t.currency) : '—'}</td>
        <td>${pill(TX_STATUS[t.status] ?? [t.status, ''])}${t.needsReview ? html` ${pill(['待核查', 'warn'])}` : ''}</td>
        <td class="wrap small muted">${t.reviewNote ?? ''}</td>
        <td class="num">${t.needsReview ? html`<button class="btn sm" data-resolve="${t.id}">处理完成</button>` : ''}</td></tr>`), review === '1' ? '没有待核查的交易 🎉' : '暂无交易')}
      ${pager(r.total, limit, params.offset, '/transactions', params)}</div>`);
  $$('input[name=f]', root).forEach((i) => i.addEventListener('change', () => go(withQuery('/transactions', { review: i.value }))));
  $$('[data-resolve]', root).forEach((b) => b.addEventListener('click', async () => {
    const note = await promptSheet({ title: '标记为已处理', label: '处理说明', placeholder: '如：已与用户确认，余额已补足' });
    if (!note) return;
    try { await adminApi('POST', `/transactions/${b.dataset.resolve}/resolve`, { note }); toast('已处理', 'success'); rerender(); } catch (e) { toast(e.message, 'error'); }
  }));
}

// ---------- issuing channels ----------
const CH_TYPE = { airwallex: 'Airwallex', mock: '模拟渠道（开发）', unknown: '未知' };
const channelLabel = (channels, name) => {
  const c = channels.find((x) => x.name === name);
  return c ? c.displayName : name;
};

async function channelsPage(root, _p, stale) {
  const r = await adminApi('GET', '/channels');
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>渠道管理</h1><p class="sub muted small">发卡上游。卡产品绑定渠道，用户选哪个产品就在哪个渠道开卡。停用的渠道不再开新卡，已有卡片照常可用。</p></div>
      <button class="btn primary" data-new-channel>${raw(icons.plus)}新增渠道</button></div>
    <div class="channel-list">${r.items.map((c) => html`
      <div class="panel panel-pad channel">
        <div class="row between wrap">
          <div><h2>${c.displayName} <span class="code-chip">${c.name}</span></h2>
            <p class="row wrap small">${pill([CH_TYPE[c.type] ?? c.type, 'info'])}
              ${c.isDefault ? pill(['默认渠道', 'ok']) : ''}${c.enabled ? pill(['开卡中', 'ok']) : pill(['已停用', 'bad'])}
              ${c.source === 'env' ? pill(['环境变量配置', '']) : ''}${c.error ? pill(['加载失败', 'bad']) : ''}</p></div>
          <div class="row wrap">
            <button class="btn sm" data-test="${c.name}">测试连接</button>
            <button class="btn sm" data-edit-channel="${c.name}">编辑</button>
            ${!c.isDefault && c.enabled ? html`<button class="btn sm" data-default="${c.name}">设为默认</button>` : ''}
            ${c.isDefault ? '' : c.enabled ? html`<button class="btn sm danger" data-disable-channel="${c.name}">停用</button>` : html`<button class="btn sm" data-enable-channel="${c.name}">启用</button>`}
            ${c.source === 'admin' && !c.usage.cards && !c.usage.cardholders && !c.usage.products && !c.isDefault ? html`<button class="btn ghost sm danger" data-delete-channel="${c.name}">删除</button>` : ''}
          </div>
        </div>
        ${c.error ? html`<div class="banner danger small">${raw(icons.alert)}<div class="grow">${c.error}</div></div>` : ''}
        <dl class="kv">
          <div><dt>持卡人类型</dt><dd>${HOLDER_POLICY[c.cardholderPolicy]?.[0] ?? c.cardholderPolicy}</dd></div>
          <div><dt>能力</dt><dd>${c.capabilities.walletCards ? '实时授权（支持钱包扣款卡）' : '仅预存额度卡'} · ${c.capabilities.secureIframe ? '安全 iframe 查看卡号' : '直接返回卡号'} · ${c.capabilities.singleUse ? '支持一次性卡' : c.singleUseSupported ? '一次性卡已关闭' : '不支持一次性卡'}</dd></div>
          ${c.type === 'airwallex' && c.config ? html`<div><dt>环境</dt><dd>${c.config.environment === 'production' ? pill(['生产', 'warn']) : pill(['沙箱', 'info'])} <span class="mono small">${c.config.clientId}</span></dd></div>` : ''}
          <div><dt>使用情况</dt><dd>${c.usage.products} 个卡产品 · ${c.usage.cardholders} 个持卡人 · ${c.usage.cards} 张卡</dd></div>
          <div><dt>Webhook 地址</dt><dd class="mono small wrap">${c.webhookUrl} <button class="btn ghost sm" data-copy="${c.webhookUrl}">复制</button></dd></div>
          ${c.capabilities.walletCards ? html`<div><dt>实时授权地址</dt><dd class="mono small wrap">${c.remoteAuthUrl} <button class="btn ghost sm" data-copy="${c.remoteAuthUrl}">复制</button></dd></div>` : ''}
        </dl>
      </div>`)}</div>`);

  const byName = (n) => r.items.find((c) => c.name === n);
  const act = async (fn, msg) => {
    try {
      const res = await guarded(fn, '修改渠道需要二次验证');
      if (!res) return;
      toast(msg, 'success');
      rerender();
    } catch (e) { toast(e.message, 'error'); }
  };
  $('[data-new-channel]', root).addEventListener('click', () => openChannelSheet(null, r.creatableTypes));
  $$('[data-edit-channel]', root).forEach((b) => b.addEventListener('click', () => openChannelSheet(byName(b.dataset.editChannel), r.creatableTypes)));
  $$('[data-copy]', root).forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); toast('已复制', 'success'); } catch { toast('复制失败，请手动选择', 'error'); }
  }));
  $$('[data-test]', root).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const t = await adminApi('POST', `/channels/${b.dataset.test}/test`);
    if (t.ok) toast(`连接正常（${t.ms} ms）`, 'success');
    else toast(`连接失败：${t.error}`, 'error', 6000);
  })));
  $$('[data-default]', root).forEach((b) => b.addEventListener('click', async () => {
    const c = byName(b.dataset.default);
    if (!(await confirmSheet({ title: '设为默认渠道', message: `没有绑定渠道的卡产品、以及没有配置卡产品时，新卡将在「${c.displayName}」开出。` , confirmLabel: '设为默认' }))) return;
    act(() => adminApi('POST', `/channels/${c.name}/default`), '已设为默认渠道');
  }));
  $$('[data-enable-channel]', root).forEach((b) => b.addEventListener('click', () => act(() => adminApi('POST', `/channels/${b.dataset.enableChannel}/enable`), '渠道已启用')));
  $$('[data-disable-channel]', root).forEach((b) => b.addEventListener('click', async () => {
    const c = byName(b.dataset.disableChannel);
    const reason = await promptSheet({ title: `停用 ${c.displayName}`, label: '停用原因', message: '停用后该渠道的卡产品对用户隐藏、不能再开新卡；已开的卡、Webhook、实时授权照常工作。', submitLabel: '确认停用', danger: true });
    if (!reason) return;
    act(() => adminApi('POST', `/channels/${c.name}/disable`, { reason }), '渠道已停用');
  }));
  $$('[data-delete-channel]', root).forEach((b) => b.addEventListener('click', async () => {
    const c = byName(b.dataset.deleteChannel);
    if (!(await confirmSheet({ title: '删除渠道', message: `删除「${c.displayName}」及其保存的密钥？此操作不可撤销。`, confirmLabel: '删除', danger: true }))) return;
    act(() => adminApi('POST', `/channels/${c.name}/delete`), '渠道已删除');
  }));
}

function openChannelSheet(c, creatableTypes) {
  const editing = Boolean(c);
  const cfg = c?.config ?? {};
  const envOnly = editing && c.source === 'env';
  const secretField = (name, label, has, required) => html`
    <label class="field"><span>${label}${has ? '（已保存，留空不修改）' : required ? '' : '（可选）'}</span>
      <input class="input mono" name="${name}" type="password" autocomplete="new-password" placeholder="${has ? '••••••••' : ''}"></label>`;
  openSheet({
    title: editing ? `编辑渠道 · ${c.displayName}` : '新增渠道',
    submitLabel: '保存',
    body: html`<div class="form">
      ${envOnly ? html`<div class="banner small">${raw(icons.alert)}<div class="grow">该渠道由服务器环境变量配置，这里只能修改显示名称和排序；密钥等配置请修改环境变量后重启。</div></div>` : ''}
      <div class="fields-2">
        <label class="field"><span>类型</span><select class="input" name="type" ${editing ? 'disabled' : ''}>
          ${(editing ? [c.type] : creatableTypes).map((t) => html`<option value="${t}">${CH_TYPE[t] ?? t}</option>`)}</select></label>
        <label class="field"><span>渠道标识</span><input class="input mono" name="name" value="${c?.name ?? ''}" ${editing ? 'disabled' : ''} placeholder="如 airwallex-hk" maxlength="32"></label>
      </div>
      <div class="fields-2">
        <label class="field"><span>显示名称</span><input class="input" name="displayName" value="${c?.displayName ?? ''}" maxlength="40" placeholder="如 Airwallex 香港"></label>
        <label class="field"><span>排序</span><input class="input" name="sortOrder" inputmode="numeric" value="${c?.sortOrder ?? 0}"></label>
      </div>
      ${editing ? '' : html`<p class="small muted">标识创建后不能修改，会出现在 Webhook 地址中（/webhooks/标识），也记录在每张卡上。</p>`}
      ${!editing || c.singleUseSupported ? html`<label class="check"><input type="checkbox" name="singleUse" ${!editing || c.capabilities.singleUse ? 'checked' : ''}> 允许开一次性卡（成功消费一次后失效）</label>` : html`<p class="small muted">该渠道不支持一次性卡。</p>`}
      <div class="form" data-awx ${envOnly ? 'hidden' : ''}>
        <h3 class="form-section">Airwallex 配置</h3>
        <div class="fields-2">
          <label class="field"><span>环境</span><select class="input" name="environment">
            <option value="sandbox" ${cfg.environment !== 'production' ? 'selected' : ''}>沙箱（api.sandbox.airwallex.com）</option>
            <option value="production" ${cfg.environment === 'production' ? 'selected' : ''}>生产（api.airwallex.com）</option></select></label>
          <label class="field"><span>Client ID</span><input class="input mono" name="clientId" value="${cfg.clientId ?? ''}" autocomplete="off"></label>
        </div>
        ${secretField('apiKey', 'API Key', cfg.hasApiKey, true)}
        ${secretField('webhookSecret', 'Webhook 密钥', cfg.hasWebhookSecret, true)}
        ${secretField('remoteAuthSecret', '实时授权密钥 shared_secret（开通后才能发钱包扣款卡）', cfg.hasRemoteAuthSecret, false)}
        <div class="fields-2">
          <label class="field"><span>查看卡号方式</span><select class="input" name="cardDetails">
            <option value="iframe" ${cfg.cardDetails !== 'api' ? 'selected' : ''}>安全 iframe（推荐，无需 PCI）</option>
            <option value="api" ${cfg.cardDetails === 'api' ? 'selected' : ''}>API 直接返回（需 PCI DSS）</option></select></label>
          <label class="field"><span>卡片用途 program.purpose</span><select class="input" name="programPurpose">
            <option value="COMMERCIAL" ${cfg.programPurpose !== 'CONSUMER' ? 'selected' : ''}>COMMERCIAL</option>
            <option value="CONSUMER" ${cfg.programPurpose === 'CONSUMER' ? 'selected' : ''}>CONSUMER</option></select></label>
        </div>
        <label class="field"><span>持卡人类型</span><select class="input" name="cardholderPolicy">
          ${Object.entries(HOLDER_POLICY).map(([v, [label]]) => html`<option value="${v}" ${(cfg.cardholderPolicy ?? 'AUTO') === v ? 'selected' : ''}>${label}</option>`)}</select></label>
        <p class="small muted" data-policy-help></p>
        <div class="fields-2">
          <label class="field"><span>API 版本（可选）</span><input class="input mono" name="apiVersion" value="${cfg.apiVersion ?? ''}" placeholder="YYYY-MM-DD"></label>
          <label class="field"><span>x-on-behalf-of（可选）</span><input class="input mono" name="onBehalfOf" value="${cfg.onBehalfOf ?? ''}" placeholder="子账户 ID"></label>
        </div>
      </div>
      <p class="small muted" data-mock-help hidden>模拟渠道不连接任何上游，仅用于本地开发和演示。</p>
    </div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const sync = () => {
        const isAwx = form.type.value === 'airwallex';
        $('[data-awx]', dlg).hidden = envOnly || !isAwx;
        $('[data-mock-help]', dlg).hidden = isAwx;
      };
      form.type.addEventListener('change', sync);
      sync();
      // CONSUMER cards must be personalized, so only real-name (INDIVIDUAL) cardholders can be used.
      const help = () => {
        const consumer = form.programPurpose.value === 'CONSUMER';
        if (consumer && form.cardholderPolicy.value !== 'INDIVIDUAL') form.cardholderPolicy.value = 'INDIVIDUAL';
        for (const o of form.cardholderPolicy.options) o.disabled = consumer && o.value !== 'INDIVIDUAL';
        $('[data-policy-help]', dlg).textContent = (consumer ? 'CONSUMER 卡必须是实名卡（Airwallex 要求 is_personalized=true），所以只能开 INDIVIDUAL 实名卡。' : '') + (HOLDER_POLICY[form.cardholderPolicy.value]?.[1] ?? '');
      };
      form.cardholderPolicy?.addEventListener('change', help);
      form.programPurpose?.addEventListener('change', help);
      if (form.cardholderPolicy) help();
    },
    async onSubmit(form) {
      const type = form.type.value;
      const displayName = form.displayName.value.trim();
      if (!displayName) throw new Error('请填写显示名称');
      const body = { displayName, sortOrder: Number(form.sortOrder.value) || 0 };
      if (form.singleUse) body.singleUse = form.singleUse.checked;
      if (!envOnly && type === 'airwallex') {
        body.config = {
          environment: form.environment.value, clientId: form.clientId.value.trim(),
          apiKey: form.apiKey.value.trim() || undefined, webhookSecret: form.webhookSecret.value.trim() || undefined,
          remoteAuthSecret: form.remoteAuthSecret.value.trim() || undefined,
          cardDetails: form.cardDetails.value, programPurpose: form.programPurpose.value, cardholderPolicy: form.cardholderPolicy.value,
          apiVersion: form.apiVersion.value.trim() || undefined, onBehalfOf: form.onBehalfOf.value.trim() || undefined,
        };
        if (!body.config.clientId) throw new Error('请填写 Client ID');
      }
      if (!editing) {
        body.name = form.name.value.trim();
        body.type = type;
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(body.name)) throw new Error('渠道标识只能用小写字母、数字和 -，以字母开头，2–32 位');
        if (type === 'mock') body.config = {};
      }
      const r = await guarded(() => adminApi('POST', editing ? `/channels/${c.name}` : '/channels', body), '修改渠道需要二次验证');
      if (!r) throw new Error('需要完成二次验证');
      toast(editing ? '渠道已保存' : '渠道已创建，记得在上游后台配置 Webhook 地址', 'success', 4000);
      rerender();
    },
  });
}

// ---------- coupons ----------
const DISCOUNT = { FREE: '免开卡费', FIXED: '抵扣金额', PERCENT: '按比例折扣' };
const discountText = (c) => (c.discountType === 'FREE' ? '免开卡费' : c.discountType === 'FIXED' ? `减 ${money(c.amount, c.currency)}` : `开卡费 ${bps(10_000 - c.percentBps)}（减 ${bps(c.percentBps)}）`);
const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);
const couponState = (c) => {
  const now = new Date().toISOString();
  if (!c.enabled) return ['已停用', ''];
  if (c.expiresAt && now >= c.expiresAt) return ['已过期', ''];
  if (c.startsAt && now < c.startsAt) return ['未开始', 'info'];
  if (c.maxUses && c.used >= c.maxUses) return ['已用完', 'warn'];
  return ['可用', 'ok'];
};

async function couponsPage(root, _p, stale) {
  const [r, products] = await Promise.all([adminApi('GET', '/coupons'), adminApi('GET', '/products')]);
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>优惠券</h1><p class="sub muted small">开卡券：开卡时输入券码抵扣开卡费。券可关联分佣者，用户用券开卡后自动成为该分佣者的下级。</p></div>
      <button class="btn primary" data-new>${raw(icons.plus)}新建开卡券</button></div>
    <div class="panel">${table(['券码', '优惠', '限制', ['已用', 'num'], '分佣者', '状态', ''],
      r.items.map((c) => html`<tr><td><b class="mono">${c.code}</b><div class="small muted">${c.name}</div></td><td>${discountText(c)}</td>
        <td class="small">${[c.productName ?? '全部产品', c.currency && c.discountType !== 'FIXED' ? c.currency : '', c.perUserLimit ? `每人 ${c.perUserLimit} 次` : '每人不限',
          c.expiresAt ? `${fmtDate(c.expiresAt, false)} 截止` : ''].filter(Boolean).join(' · ')}</td>
        <td class="num">${c.used}${c.maxUses ? ` / ${c.maxUses}` : ''}</td>
        <td class="small">${c.referrerEmail ? html`<a href="#/users/${c.referrerId}">${c.referrerEmail}</a>` : '—'}</td><td>${pill(couponState(c))}</td>
        <td class="num"><button class="btn ghost sm" data-uses="${c.id}">记录</button><button class="btn ghost sm" data-edit="${c.id}">编辑</button>
          <button class="btn ghost sm ${c.enabled ? 'danger' : ''}" data-toggle="${c.id}">${c.enabled ? '停用' : '启用'}</button></td></tr>`), '还没有优惠券')}</div>`);
  const byId = (id) => r.items.find((c) => c.id === id);
  $('[data-new]', root).addEventListener('click', () => openCouponSheet(null, products.items));
  root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openCouponSheet(byId(b.dataset.edit), products.items)));
  root.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const c = byId(b.dataset.toggle);
    await adminApi('POST', `/coupons/${c.id}/${c.enabled ? 'disable' : 'enable'}`);
    toast(c.enabled ? '已停用' : '已启用', 'success');
    rerender();
  })));
  root.querySelectorAll('[data-uses]').forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const c = byId(b.dataset.uses);
    const u = await adminApi('GET', `/coupons/${c.id}/redemptions`);
    openSheet({
      title: `使用记录 · ${c.code}`,
      body: html`<div class="stack">${table(['时间', '用户', ['开卡费', 'num'], ['抵扣', 'num'], ''],
        u.items.map((x) => html`<tr><td>${fmtDate(x.createdAt)}</td><td><a href="#/users/${x.userId}">${x.userEmail}</a></td><td class="num">${money(x.feeBefore, x.currency)}</td>
          <td class="num">${money(x.discount, x.currency)}</td><td>${x.releasedAt ? pill(['开卡失败，已退回', '']) : ''}</td></tr>`), '还没有人用过')}</div>`,
    });
  })));
}

function openCouponSheet(c, products) {
  openSheet({
    title: c ? `编辑开卡券 · ${c.code}` : '新建开卡券',
    submitLabel: '保存',
    body: html`<div class="form">
      <div class="fields-2">
        <label class="field"><span>券码</span><input class="input mono" name="code" value="${c?.code ?? ''}" maxlength="32" placeholder="如 VIP2026"></label>
        <label class="field"><span>名称</span><input class="input" name="name" value="${c?.name ?? ''}" maxlength="60" placeholder="如 新用户免开卡费"></label>
      </div>
      <div class="fields-3">
        <label class="field"><span>优惠方式</span><select class="input" name="type">${Object.entries(DISCOUNT).map(([k, l]) => html`<option value="${k}" ${(c?.discountType ?? 'FREE') === k ? 'selected' : ''}>${l}</option>`)}</select></label>
        <label class="field" data-f="amount"><span>抵扣金额</span><input class="input" name="amount" inputmode="decimal" value="${c?.discountType === 'FIXED' ? c.amount / 100 : ''}" placeholder="如 5.00"></label>
        <label class="field" data-f="percent"><span>减免比例（%）</span><input class="input" name="percent" inputmode="decimal" value="${c?.discountType === 'PERCENT' ? c.percentBps / 100 : ''}" placeholder="如 50 = 开卡费五折"></label>
        <label class="field"><span data-cur-label>币种</span><select class="input" name="currency"><option value="">不限</option>${CURRENCIES.map((x) => html`<option ${c?.currency === x ? 'selected' : ''}>${x}</option>`)}</select></label>
      </div>
      <label class="field"><span>适用卡产品</span><select class="input" name="productId"><option value="">全部产品</option>${products.map((p) => html`<option value="${p.id}" ${c?.productId === p.id ? 'selected' : ''}>${p.name}</option>`)}</select></label>
      <div class="fields-2">
        <label class="field"><span>总共可用次数（0 = 不限）</span><input class="input" name="maxUses" inputmode="numeric" value="${c?.maxUses ?? 0}"></label>
        <label class="field"><span>每人可用次数（0 = 不限）</span><input class="input" name="perUser" inputmode="numeric" value="${c?.perUserLimit ?? 1}"></label>
      </div>
      <div class="fields-2">
        <label class="field"><span>开始时间（可选）</span><input class="input" type="datetime-local" name="startsAt" value="${toLocalInput(c?.startsAt)}"></label>
        <label class="field"><span>结束时间（可选）</span><input class="input" type="datetime-local" name="expiresAt" value="${toLocalInput(c?.expiresAt)}"></label>
      </div>
      <label class="field"><span>关联分佣者邮箱（可选）</span><input class="input" name="referrer" value="${c?.referrerEmail ?? ''}" placeholder="用户用这张券开卡后成为他的下级"></label>
      <p class="small muted">分佣者的佣金比例在「用户 → 详情 → 上级 / 分佣比例」里设置；没设比例时只绑定上下级，不返佣。已有上级的用户用券不会换上级。</p>
      <label class="field"><span>备注（可选）</span><input class="input" name="note" value="${c?.note ?? ''}" maxlength="200"></label>
      ${c ? '' : html`<label class="check"><input type="checkbox" name="enabled" checked> 立即启用</label>`}
    </div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const sync = () => {
        const t = form.type.value;
        $('[data-f=amount]', dlg).style.display = t === 'FIXED' ? '' : 'none';
        $('[data-f=percent]', dlg).style.display = t === 'PERCENT' ? '' : 'none';
        $('[data-cur-label]', dlg).textContent = t === 'FIXED' ? '币种（必填）' : '限定币种';
      };
      form.type.addEventListener('change', sync);
      sync();
    },
    async onSubmit(form) {
      const t = form.type.value;
      const int = (el, label) => {
        const n = Number(el.value.trim() || 0);
        if (!(Number.isInteger(n) && n >= 0)) throw new Error(`${label}请填 0 或正整数`);
        return n;
      };
      const body = {
        code: form.code.value.trim(), name: form.name.value.trim(), discountType: t,
        currency: form.currency.value || null, productId: form.productId.value || null,
        maxUses: int(form.maxUses, '总共可用次数'), perUserLimit: int(form.perUser, '每人可用次数'),
        startsAt: fromLocalInput(form.startsAt.value), expiresAt: fromLocalInput(form.expiresAt.value),
        referrerEmail: form.referrer.value.trim() || null, note: form.note.value.trim() || null,
      };
      if (!body.code) throw new Error('请填写券码');
      if (!body.name) throw new Error('请填写名称');
      if (t === 'FIXED') {
        if (!body.currency) throw new Error('抵扣金额券需要选择币种');
        body.amount = toMinor(form.amount.value, body.currency);
        if (!(body.amount > 0)) throw new Error('请填写抵扣金额');
      }
      if (t === 'PERCENT') {
        body.percentBps = Math.round(Number(form.percent.value) * 100);
        if (!(body.percentBps > 0 && body.percentBps <= 10_000)) throw new Error('减免比例需在 0–100 之间');
      }
      if (!c) body.enabled = form.enabled.checked;
      const r = await guarded(() => adminApi('POST', c ? `/coupons/${c.id}` : '/coupons', body), '修改优惠券需要二次验证');
      if (!r) throw new Error('需要完成二次验证');
      toast(c ? '已保存' : `开卡券 ${r.code} 已创建`, 'success');
      rerender();
    },
  });
}

async function pricingPage(root, _p, stale) {
  const [products, rules, channels, st] = await Promise.all([adminApi('GET', '/products'), adminApi('GET', '/fee-rules?scope=global'), adminApi('GET', '/channels'), adminApi('GET', '/settings')]);
  const defaults = { regular: st.cards.regular, singleUse: st.cards.singleUse };
  if (stale()) return;
  const productName = (pid) => products.items.find((p) => p.id === pid)?.name ?? '全部产品';
  const byKind = (k) => rules.items.filter((r) => r.kind === k);
  const scope = (r, k) => {
    if (isIssueKind(k)) return html`${productName(r.productId)}${r.currency ? html` <span class="code-chip">${r.currency}</span>` : ''}`;
    if (k === 'FX') {
      const cur = r.currency ? html`商户币种 <span class="code-chip">${r.currency}</span>` : '所有外币';
      return r.productId ? html`${productName(r.productId)} · ${cur}` : r.currency ? cur : '默认（所有产品、所有外币）';
    }
    return r.currency ? html`<span class="code-chip">${r.currency}</span>` : '所有币种';
  };
  const ruleRows = (k) => byKind(k).map((r) => html`<tr>
    <td>${scope(r, k)}</td>
    <td class="num">${r.fixedAmount && r.currency ? money(r.fixedAmount, r.currency) : '—'}</td><td class="num">${r.rateBps ? bps(r.rateBps) : '—'}</td>
    <td class="num"><button class="btn ghost sm" data-edit-rule="${r.id}">编辑</button><button class="btn ghost sm danger" data-del-rule="${r.id}">删除</button></td></tr>`);
  const defaultIssue = byKind('ISSUE').find((r) => !r.productId && r.currency === 'USD');
  const defaultSuIssue = byKind('ISSUE_SINGLE_USE').find((r) => !r.productId && r.currency === 'USD') ?? defaultIssue;
  const feeOr = (own, def) => (own ? money(own.amount, own.currency) : html`<span class="muted">默认 ${def ? money(def.fixedAmount, 'USD') : '免费'}</span>`);
  const issueCell = (p) => {
    const reg = p.cardTypes !== 'SINGLE_USE';
    const su = p.cardTypes !== 'REGULAR' && p.singleUseAvailable;
    // Single-use cards without their own fee pay the product's (or default) regular issue fee.
    const suOwn = p.fees.singleUseIssueFee ?? (defaultSuIssue === defaultIssue ? p.fees.issueFee : null);
    return html`${reg ? html`<div>${su ? '普通 ' : ''}${feeOr(p.fees.issueFee, defaultIssue)}</div>` : ''}${su ? html`<div>一次性 ${feeOr(suOwn, defaultSuIssue)}</div>` : ''}`;
  };
  const defaultFx = byKind('FX').find((r) => !r.productId && !r.currency);
  const channelCell = (p) => {
    const c = channels.items.find((x) => x.name === p.channel);
    return html`${c ? c.displayName : p.channel}${p.provider ? '' : html` <span class="small muted">（默认渠道）</span>`}${c && !c.enabled ? html` ${pill(['已停用', 'bad'])}` : ''}`;
  };
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>产品与费率</h1><p class="sub muted small">修改即时生效（对新交易）。卡产品可单独设置开卡费和换汇费，不设置则使用下面的平台默认；用户专属费率在用户详情页设置，优先级最高。</p></div></div>
    <div class="section-title"><h2>卡产品</h2><button class="btn sm primary" data-new-product>${raw(icons.plus)}新建产品</button></div>
    <div class="panel">${table(['名称', '发卡渠道', 'BIN', '卡类型 / 额度', ['开卡费', 'num'], ['换汇费', 'num'], '状态', ['排序', 'num'], ''],
      products.items.map((p) => html`<tr><td><b>${p.name}</b>${p.description ? html`<div class="small muted wrap">${p.description}</div>` : ''}</td>
        <td>${channelCell(p)}</td><td class="mono">${p.bin ?? '渠道默认'}</td><td class="small">${cardTypesCell(p)}</td>
        <td class="num small">${issueCell(p)}</td>
        <td class="num">${p.fees.fxRateBps !== null ? bps(p.fees.fxRateBps) : html`<span class="muted">默认 ${defaultFx ? bps(defaultFx.rateBps) : '免费'}</span>`}</td>
        <td>${p.enabled ? pill(['上架', 'ok']) : pill(['下架', ''])}${p.requireKyc ? html` ${pill(['需实名', 'info'])}` : ''}</td><td class="num">${p.sortOrder}</td>
        <td class="num"><button class="btn ghost sm" data-edit-product="${p.id}">编辑</button></td></tr>`), '尚未配置卡产品：开卡将使用默认渠道和渠道默认 BIN')}</div>
    ${['ISSUE', 'ISSUE_SINGLE_USE', 'DEPOSIT', 'FX'].map((k) => html`
      <div class="section-title"><h2>${KIND[k]}</h2><button class="btn sm" data-new-rule="${k}">${raw(icons.plus)}添加</button></div>
      <p class="small muted rule-help">${{ ISSUE: '每张卡开卡时一次性从钱包扣除；开卡失败自动退回。', ISSUE_SINGLE_USE: '一次性卡开卡时扣除，规则同开卡费。没有匹配的一次性卡规则时，一次性卡按"开卡费"收取。', DEPOSIT: '充值到账时按比例 + 固定金额扣除（进入钱包，不区分卡产品）。', FX: '商户币种与卡币种不同时，按入账金额的比例收取；授权时一并冻结。可按卡产品、商户币种设置，最具体的规则优先。' }[k]}</p>
      <div class="panel">${table(['适用范围', ['固定金额', 'num'], ['比例', 'num'], ''], ruleRows(k), k === 'ISSUE_SINGLE_USE' ? '未设置（按开卡费收取）' : '未设置（免费）')}</div>`)}`);

  $('[data-new-product]', root).addEventListener('click', () => openProductSheet(null, channels, defaults));
  $$('[data-edit-product]', root).forEach((b) => b.addEventListener('click', () => openProductSheet(products.items.find((p) => p.id === b.dataset.editProduct), channels, defaults)));
  $$('[data-new-rule]', root).forEach((b) => b.addEventListener('click', () => openRuleSheet(products.items, { kind: b.dataset.newRule })));
  $$('[data-edit-rule]', root).forEach((b) => b.addEventListener('click', () => openRuleSheet(products.items, rules.items.find((r) => r.id === b.dataset.editRule))));
  bindRuleDelete(root);
}

function bindRuleDelete(root) {
  $$('[data-del-rule]', root).forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmSheet({ title: '删除费率', message: '删除后将回落到更通用的规则（或免费）。', confirmLabel: '删除', danger: true }))) return;
    try {
      if (await guarded(() => adminApi('POST', `/fee-rules/${b.dataset.delRule}/delete`))) { toast('已删除', 'success'); rerender(); }
    } catch (e) { toast(e.message, 'error'); }
  }));
}

// Card amount ranges: minor units of the card's currency (all card currencies have 2 decimals); max 0 = no cap.
const rangeText = (r) => (r.min || r.max ? `${(r.min / 100).toFixed(2)} – ${r.max ? (r.max / 100).toFixed(2) : '不限'}` : '不限');
const rangeFields = (prefix, own, def) => html`<div class="fields-2">
  <label class="field"><span>最小额度</span><input class="input" name="${prefix}Min" inputmode="decimal" value="${own ? own.min / 100 : ''}" placeholder="默认 ${(def.min / 100).toFixed(2)}"></label>
  <label class="field"><span>最大额度（0 = 不限）</span><input class="input" name="${prefix}Max" inputmode="decimal" value="${own ? own.max / 100 : ''}" placeholder="默认 ${def.max ? (def.max / 100).toFixed(2) : '不限'}"></label></div>`;
/** Both blank → null (use default, if allowed); otherwise { min, max } in minor units. */
function readRange(form, prefix, label, allowDefault = true) {
  const minRaw = form[`${prefix}Min`].value.trim();
  const maxRaw = form[`${prefix}Max`].value.trim();
  if (allowDefault && minRaw === '' && maxRaw === '') return null;
  const min = minRaw === '' ? 0 : toMinor(minRaw, 'USD');
  const max = maxRaw === '' ? 0 : toMinor(maxRaw, 'USD');
  if (!(min >= 0) || !(max >= 0)) throw new Error(`${label}额度格式不正确（最多两位小数）`);
  if (max > 0 && min > max) throw new Error(`${label}最小额度不能大于最大额度`);
  return { min, max };
}
const CARD_TYPE_LABEL = { ALL: '普通卡 + 一次性卡', REGULAR: '仅普通卡', SINGLE_USE: '仅一次性卡' };
function cardTypesCell(p) {
  const own = (k) => (p.limits[k] ? '' : html` <span class="muted">默认</span>`);
  const rows = [];
  if (p.cardTypes !== 'SINGLE_USE') rows.push(html`<div>普通卡 ${rangeText(p.ranges.regular)}${own('regular')}</div>`);
  if (p.cardTypes !== 'REGULAR') {
    rows.push(p.singleUseAvailable
      ? html`<div>一次性卡 ${rangeText(p.ranges.singleUse)}${own('singleUse')}</div>`
      : html`<div class="muted">一次性卡（渠道未开启）</div>`);
  }
  return html`${rows}`;
}

const majorOf = (minor, currency) => minor / 10 ** new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;

function openProductSheet(p, channels, defaults) {
  // Channels a product may be put on: enabled ones, plus its current one (even if disabled).
  const choices = channels.items.filter((c) => c.enabled || c.name === p?.channel);
  const selected = p ? p.channel : channels.defaultChannel;
  const fee = p?.fees ?? { issueFee: null, singleUseIssueFee: null, fxRateBps: null };
  const feeCur = fee.issueFee?.currency ?? fee.singleUseIssueFee?.currency ?? 'USD';
  openSheet({
    title: p ? '编辑卡产品' : '新建卡产品',
    submitLabel: '保存',
    body: html`<div class="form">
      <label class="field"><span>名称</span><input class="input" name="name" maxlength="60" value="${p?.name ?? ''}" placeholder="如：Visa 标准卡"></label>
      <label class="field"><span>发卡渠道</span><select class="input" name="provider">${choices.map((c) => html`
        <option value="${c.name}" ${c.name === selected ? 'selected' : ''}>${c.displayName}（${c.name}）${c.enabled ? '' : ' · 已停用'}${c.capabilities.walletCards ? ' · 支持钱包扣款' : ''}</option>`)}</select>
        ${p ? html`<span class="hint">更换渠道只影响之后新开的卡，已开的卡仍在原渠道。</span>` : ''}</label>
      <div class="fields-2">
        <label class="field"><span>BIN（6 或 8 位，可空）</span><input class="input mono" name="bin" inputmode="numeric" maxlength="8" value="${p?.bin ?? ''}" placeholder="留空用渠道默认"></label>
        <label class="field"><span>排序</span><input class="input" name="sortOrder" inputmode="numeric" value="${p?.sortOrder ?? 0}"></label>
      </div>
      <label class="field"><span>说明</span><input class="input" name="description" maxlength="200" value="${p?.description ?? ''}" placeholder="展示给用户的用途说明"></label>
      <h3 class="form-section">卡类型与额度</h3>
      <label class="field"><span>可开卡类型</span><select class="input" name="cardTypes">
        ${Object.entries(CARD_TYPE_LABEL).map(([v, t]) => html`<option value="${v}" ${(p?.cardTypes ?? 'ALL') === v ? 'selected' : ''}>${t}</option>`)}</select>
        <span class="hint" data-su-hint></span></label>
      <p class="small muted">额度按卡币种计（预存卡为开卡划入的额度及充值后的总额；钱包扣款卡为累计上限，未设则为单笔限额）。留空 = 使用系统设置里的平台默认。</p>
      <div data-range="regular"><b class="small">普通卡</b>${rangeFields('regular', p?.limits?.regular, defaults.regular)}</div>
      <div data-range="singleUse"><b class="small">一次性卡</b>${rangeFields('singleUse', p?.limits?.singleUse, defaults.singleUse)}</div>
      <h3 class="form-section">产品费率</h3>
      <p class="small muted">留空 = 使用平台默认费率；填 0 = 该产品免费。用户专属费率仍优先。</p>
      <div class="fields-2">
        <label class="field"><span>开卡费</span><div class="row"><select class="input" name="feeCurrency" aria-label="开卡费币种">${CURRENCIES.map((c) => html`<option ${c === feeCur ? 'selected' : ''}>${c}</option>`)}</select>
          <input class="input" name="issueFee" inputmode="decimal" value="${fee.issueFee ? majorOf(fee.issueFee.amount, fee.issueFee.currency) : ''}" placeholder="默认"></div></label>
        <label class="field" data-su-fee><span>一次性卡开卡费（同币种）</span><input class="input" name="suIssueFee" inputmode="decimal" value="${fee.singleUseIssueFee ? majorOf(fee.singleUseIssueFee.amount, fee.singleUseIssueFee.currency) : ''}" placeholder="默认"></label>
      </div>
      <label class="field narrow-field"><span>换汇费（%）</span><input class="input" name="fxRate" inputmode="decimal" value="${fee.fxRateBps !== null ? fee.fxRateBps / 100 : ''}" placeholder="默认"></label>
      <p class="small muted">一次性卡开卡费留空时，依次使用：平台默认一次性卡开卡费 → 本产品开卡费 → 平台默认开卡费。</p>
      <label class="check"><input type="checkbox" name="enabled" ${p?.enabled === false ? '' : 'checked'}> 上架（用户可选择）</label>
      <label class="check"><input type="checkbox" name="requireKyc" ${p?.requireKyc ? 'checked' : ''}> 需要实名认证才能开卡（实名审核通过后才能开这个产品的卡）</label>
      <p class="small muted">BIN 需先在发卡渠道开通，否则开卡会被渠道拒绝。按商户币种的换汇费可在下方"换汇费"规则里针对该产品添加。</p></div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const sync = () => {
        const t = form.cardTypes.value;
        $('[data-range=regular]', dlg).hidden = t === 'SINGLE_USE';
        $('[data-range=singleUse]', dlg).hidden = t === 'REGULAR';
        $('[data-su-fee]', dlg).hidden = t === 'REGULAR';
        const ch = channels.items.find((c) => c.name === form.provider.value);
        $('[data-su-hint]', dlg).textContent = ch && !ch.capabilities.singleUse && t !== 'REGULAR'
          ? '所选渠道未开启一次性卡，用户在该产品下只能开普通卡' : '';
      };
      form.cardTypes.addEventListener('change', sync);
      form.provider.addEventListener('change', sync);
      sync();
    },
    async onSubmit(form) {
      const cardTypes = form.cardTypes.value;
      const limits = {};
      const reg = cardTypes === 'SINGLE_USE' ? null : readRange(form, 'regular', '普通卡');
      const su = cardTypes === 'REGULAR' ? null : readRange(form, 'singleUse', '一次性卡');
      if (reg) limits.regular = reg;
      if (su) limits.singleUse = su;
      const issueRaw = form.issueFee.value.trim();
      const fxRaw = form.fxRate.value.trim();
      const issueAmount = issueRaw === '' ? null : toMinor(issueRaw, form.feeCurrency.value);
      if (issueAmount !== null && !(issueAmount >= 0)) throw new Error('开卡费格式不正确');
      const suRaw = cardTypes === 'REGULAR' ? '' : form.suIssueFee.value.trim();
      const suAmount = suRaw === '' ? null : toMinor(suRaw, form.feeCurrency.value);
      if (suAmount !== null && !(suAmount >= 0)) throw new Error('一次性卡开卡费格式不正确');
      const fx = fxRaw === '' ? null : Number(fxRaw);
      if (fx !== null && !(fx >= 0 && fx <= 100)) throw new Error('换汇费需在 0–100% 之间');
      const body = {
        name: form.name.value.trim(), provider: form.provider.value, bin: form.bin.value.trim() || null,
        description: form.description.value.trim() || null, sortOrder: Number(form.sortOrder.value) || 0, enabled: form.enabled.checked,
        cardTypes, limits, requireKyc: form.requireKyc.checked,
        fees: {
          issueFee: issueAmount === null ? null : { currency: form.feeCurrency.value, amount: issueAmount },
          singleUseIssueFee: suAmount === null ? null : { currency: form.feeCurrency.value, amount: suAmount },
          fxRateBps: fx === null ? null : Math.round(fx * 100),
        },
      };
      if (!body.name) throw new Error('请填写名称');
      if (!body.provider) throw new Error('请选择发卡渠道（先在"渠道管理"中添加）');
      const r = await guarded(() => adminApi('POST', p ? `/products/${p.id}` : '/products', body));
      if (!r) throw new Error('需要完成二次验证');
      toast('已保存', 'success');
      rerender();
    },
  });
}

function openRuleSheet(products, init = {}) {
  const editing = Boolean(init.id);
  const kind0 = init.kind ?? 'ISSUE';
  const fixedMajor = init.fixedAmount && init.currency ? (init.fixedAmount / 10 ** new Intl.NumberFormat('en', { style: 'currency', currency: init.currency }).resolvedOptions().maximumFractionDigits) : '';
  openSheet({
    title: `${editing ? '编辑' : '添加'}${init.userId ? '专属' : ''}费率`,
    submitLabel: '保存',
    body: html`<div class="form">
      <label class="field"><span>类型</span><select class="input" name="kind" ${editing ? 'disabled' : ''}>${Object.entries(KIND).map(([k, l]) => html`<option value="${k}" ${k === kind0 ? 'selected' : ''}>${l}</option>`)}</select></label>
      <label class="field" data-f="product"><span>卡产品</span><select class="input" name="productId" ${editing ? 'disabled' : ''}><option value="">全部产品</option>${products.map((p) => html`<option value="${p.id}" ${init.productId === p.id ? 'selected' : ''}>${p.name}${p.bin ? `（${p.bin}）` : ''}</option>`)}</select></label>
      <label class="field"><span data-currency-label>币种</span><select class="input" name="currency" ${editing ? 'disabled' : ''}><option value="">—</option>${[...CURRENCIES, 'JPY', 'CNY'].map((c) => html`<option ${init.currency === c ? 'selected' : ''}>${c}</option>`)}</select></label>
      <div class="fields-2">
        <label class="field" data-f="fixed"><span>固定金额</span><input class="input" name="fixed" inputmode="decimal" value="${fixedMajor}" placeholder="0.00"></label>
        <label class="field" data-f="rate"><span>比例（%）</span><input class="input" name="rate" inputmode="decimal" value="${init.rateBps ? init.rateBps / 100 : ''}" placeholder="如 1.5"></label>
      </div>
      <p class="small muted" data-help></p></div>`,
    onOpen(dlg) {
      const form = $('form', dlg);
      const sync = () => {
        const k = form.kind.value;
        $('[data-f=product]', dlg).classList.toggle('hidden', k === 'DEPOSIT');
        $('[data-f=fixed]', dlg).classList.toggle('hidden', k === 'FX');
        $('[data-f=rate]', dlg).classList.toggle('hidden', isIssueKind(k));
        $('[data-currency-label]', dlg).textContent = k === 'FX' ? '商户币种（留空 = 所有外币的默认费率）' : isIssueKind(k) ? '卡币种（必填）' : '充值币种（留空 = 所有币种，仅比例生效）';
        $('[data-help]', dlg).textContent = { ISSUE: '每张卡收取的固定开卡费，按卡产品 + 卡币种设置。', ISSUE_SINGLE_USE: '一次性卡收取的固定开卡费，按卡产品 + 卡币种设置；没有匹配规则时按普通开卡费收取。', DEPOSIT: '手续费 = 充值金额 × 比例 + 固定金额，不超过充值金额。', FX: '按入账金额收取，最精确的规则优先：用户专属 > 卡产品 > 商户币种 > 默认。' }[k];
      };
      form.kind.addEventListener('change', sync);
      sync();
    },
    async onSubmit(form) {
      const kind = form.kind.value;
      const currency = form.currency.value || null;
      const fixedRaw = form.fixed.value.trim();
      const rateRaw = form.rate.value.trim();
      if (isIssueKind(kind) && !currency) throw new Error('开卡费需选择卡币种');
      if (fixedRaw && !currency) throw new Error('固定金额需选择币种');
      const fixedAmount = kind === 'FX' || !fixedRaw ? 0 : toMinor(fixedRaw, currency);
      if (Number.isNaN(fixedAmount)) throw new Error('固定金额格式不正确');
      const rate = isIssueKind(kind) || !rateRaw ? 0 : Number(rateRaw);
      if (!(rate >= 0 && rate <= 100)) throw new Error('比例需在 0–100% 之间');
      const body = {
        kind, currency, fixedAmount, rateBps: Math.round(rate * 100),
        productId: kind !== 'DEPOSIT' ? form.productId.value || null : null, userId: init.userId ?? null,
      };
      const r = await guarded(() => adminApi('POST', '/fee-rules', body));
      if (!r) throw new Error('需要完成二次验证');
      toast('费率已保存', 'success');
      rerender();
    },
  });
}

const TERMINAL = new Set(['CLOSED', 'EXPIRED', 'FAILED', 'LOST', 'STOLEN']);
const limitText = (n) => (n ? `${n} 张` : '不限');
const DEPOSIT_STATUS = { CREATING: ['创建中', 'info'], PENDING: ['待支付', 'warn'], PAID: ['已到账', 'ok'], EXPIRED: ['已过期', ''], FAILED: ['失败', 'bad'] };
const GATEWAY = { bepusdt: 'BEpusdt', epay: '易支付', mock: '模拟支付' };
const EPAY_TYPE = { alipay: '支付宝', wxpay: '微信支付', qqpay: 'QQ 钱包', bank: '云闪付', jdpay: '京东支付', paypal: 'PayPal' };

async function depositsPage(root, _p, stale) {
  const query = q();
  const params = { q: query.get('q') ?? '', status: query.get('status') ?? '', offset: Number(query.get('offset') ?? 0) };
  const limit = 30;
  const r = await adminApi('GET', withQuery('/deposits', { ...params, limit }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>充值订单</h1><p class="sub muted small">共 ${r.total} 笔。网关回调验签通过后自动到账；链上已到账但未回调的，可人工确认。</p></div></div>
    <form class="filters" data-search>
      <input class="input" name="q" value="${params.q}" placeholder="邮箱 / 订单号 / 网关单号 / 交易哈希">
      <select class="input" name="status"><option value="">全部状态</option>${Object.entries(DEPOSIT_STATUS).map(([k, [l]]) => html`<option value="${k}" ${params.status === k ? 'selected' : ''}>${l}</option>`)}</select>
      <button class="btn" type="submit">筛选</button></form>
    <div class="panel">${table(['时间', '用户', ['金额', 'num'], '通道', '应付', '状态', '交易哈希', ''],
      r.items.map((o) => html`<tr><td>${fmtDate(o.createdAt)}</td><td><a href="#/users/${o.userId}">${o.userEmail}</a></td>
        <td class="num">${money(o.amount, o.currency)}${o.fee ? html`<div class="small muted">到账 ${money(o.amount - o.fee, o.currency)}</div>` : ''}</td><td>${GATEWAY[o.gateway] ?? o.gateway} <span class="muted small">${o.payMethod ?? ''}</span></td>
        <td class="mono small">${o.payAmount ?? '—'}</td>
        <td>${pill(DEPOSIT_STATUS[o.status] ?? [o.status, ''])}${o.paidBy && o.paidBy !== 'gateway' ? html` ${pill(['人工', 'info'])}` : ''}${o.failureReason ? html` <span class="small muted" title="${o.failureReason}">${o.failureReason.slice(0, 30)}</span>` : ''}</td>
        <td class="mono small wrap">${o.txId ?? ''}</td>
        <td class="num">${o.status !== 'PAID' ? html`<button class="btn ghost sm" data-paid="${o.id}" data-label="${money(o.amount, o.currency)} · ${o.userEmail}">确认到账</button>` : ''}</td></tr>`))}
      ${pager(r.total, limit, params.offset, '/deposits', params)}</div>`);
  $('[data-search]', root).addEventListener('submit', (e) => { e.preventDefault(); go(withQuery('/deposits', { q: e.target.q.value.trim(), status: e.target.status.value })); });
  $$('[data-paid]', root).forEach((b) => b.addEventListener('click', () => openSheet({
    title: '人工确认到账',
    submitLabel: '确认入账',
    danger: true,
    body: html`<div class="form">
      <div class="banner warn small">${raw(icons.alert)}<div class="grow">将给用户入账 <b>${b.dataset.label}</b>（按费率扣充值手续费）。请先在链上核实收款，操作会记入审计日志。</div></div>
      <label class="field"><span>交易哈希（建议填写）</span><input class="input mono" name="txId" maxlength="200"></label>
      <label class="field"><span>原因</span><input class="input" name="reason" maxlength="200" placeholder="如：链上已到账，网关未回调"></label></div>`,
    async onSubmit(form) {
      const reason = form.reason.value.trim();
      if (reason.length < 2) throw new Error('请填写原因');
      const r = await guarded(() => adminApi('POST', `/deposits/${b.dataset.paid}/mark-paid`, { reason, txId: form.txId.value.trim() || undefined }));
      if (!r) throw new Error('需要完成二次验证');
      toast(`已入账 ${money(r.deposit.credited, r.order.currency)}`, 'success');
      rerender();
    },
  })));
}

const SMTP_SOURCE = { settings: ['后台配置生效', 'ok'], env: ['使用环境变量 SMTP_URL', 'info'], none: ['未配置：邮件只记录不发送', 'warn'] };
const TRADE_TYPES = [
  ['usdt.trc20', 'USDT · TRON (TRC20)'], ['usdt.bep20', 'USDT · BSC (BEP20)'], ['usdt.erc20', 'USDT · Ethereum (ERC20)'], ['usdt.polygon', 'USDT · Polygon'],
  ['usdt.arbitrum', 'USDT · Arbitrum One'], ['usdt.solana', 'USDT · Solana'], ['usdt.aptos', 'USDT · Aptos'], ['usdt.xlayer', 'USDT · X Layer'],
  ['usdt.plasma', 'USDT · Plasma'], ['usdt.ton', 'USDT · TON'], ['usdc.trc20', 'USDC · TRON'], ['usdc.bep20', 'USDC · BSC'], ['usdc.erc20', 'USDC · Ethereum'],
  ['usdc.polygon', 'USDC · Polygon'], ['usdc.arbitrum', 'USDC · Arbitrum One'], ['usdc.solana', 'USDC · Solana'], ['usdc.base', 'USDC · Base'],
  ['usdc.aptos', 'USDC · Aptos'], ['usdc.xlayer', 'USDC · X Layer'], ['tron.trx', 'TRX'], ['ethereum.eth', 'ETH'], ['bsc.bnb', 'BNB'], ['ton.gram', 'TON'],
];
const major = (minor) => (minor / 100).toFixed(2);

async function settingsPage(root, _p, stale) {
  const st = await adminApi('GET', '/settings');
  if (stale()) return;
  const { branding: br, smtp, cards, bepusdt: b, epay: ep, deposits, currencies: cu } = st;
  const GATEWAY_NAME = GATEWAY;
  const onGateways = cu.gateways ?? [];
  const gwPill = (name) => (onGateways.some((g) => g.name === name) ? pill(['已开放充值', 'ok']) : deposits.gateway === 'mock' ? pill(['未启用（开发环境用模拟支付）', 'warn']) : pill(['未启用', 'warn']));
  const curBoxes = (name, selected, note) => html`<div class="row wrap">${cu.choices.map((c) => html`<label class="check"><input type="checkbox" name="${name}" value="${c}" ${selected.includes(c) ? 'checked' : ''}> ${c}${note?.(c) ?? ''}</label>`)}</div>`;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>系统设置</h1><p class="sub muted small">保存前需要二次验证；密码和令牌加密存储，保存后不再显示。</p></div></div>
    <div class="stack">
      <form class="panel panel-pad form" data-branding>
        <h2>站点</h2>
        <p class="small muted">显示在浏览器标签页、页面左上角、邮件标题、身份验证器和支付说明里。</p>
        <label class="field"><span>站点名称</span><input class="input" name="siteName" maxlength="40" value="${br.siteName}" placeholder="${br.defaultName}（留空使用环境变量 APP_NAME）"></label>
        <div class="field"><span>站点图标</span>
          <div class="row wrap">
            <span class="icon-preview"><img data-icon-preview src="${br.iconUrl}" alt="站点图标"></span>
            <label class="btn">${raw(icons.plus)}选择图片<input type="file" name="icon" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/x-icon,.ico,.svg" hidden></label>
            ${br.hasIcon ? html`<button class="btn ghost danger" type="button" data-icon-remove>恢复默认图标</button>` : ''}
          </div>
          <small class="muted" data-icon-note>${br.hasIcon ? `当前：${ICON_TYPE[br.iconMime] ?? br.iconMime}，${Math.ceil(br.iconSize / 1024)} KB` : '当前使用默认图标'}。支持 PNG、JPG、GIF、WebP、ICO、SVG，不超过 256 KB，建议正方形、至少 64×64。</small></div>
        <div class="row wrap"><button class="btn primary" type="submit">保存</button>${br.updatedAt ? html`<span class="small muted">更新于 ${fmtDate(br.updatedAt)}</span>` : ''}</div>
      </form>

      <form class="panel panel-pad form" data-smtp>
        <div class="row between"><h2>邮件发送（SMTP）</h2>${pill(SMTP_SOURCE[smtp.activeSource])}</div>
        <p class="small muted">用于邮箱验证、找回密码、安全验证码。启用后优先于环境变量 SMTP_URL。</p>
        <label class="check"><input type="checkbox" name="enabled" ${smtp.enabled ? 'checked' : ''}> 启用</label>
        <div class="fields-2">
          <label class="field"><span>服务器地址</span><input class="input" name="host" value="${smtp.host}" placeholder="smtp.example.com"></label>
          <div class="fields-2">
            <label class="field"><span>端口</span><input class="input" name="port" inputmode="numeric" value="${smtp.port}"></label>
            <label class="field"><span>加密</span><select class="input" name="secure">
              <option value="1" ${smtp.secure ? 'selected' : ''}>SSL/TLS</option><option value="0" ${smtp.secure ? '' : 'selected'}>STARTTLS</option></select></label>
          </div>
        </div>
        <div class="fields-2">
          <label class="field"><span>用户名</span><input class="input" name="user" value="${smtp.user}" autocomplete="off"></label>
          <label class="field"><span>密码 / 授权码</span><input class="input" type="password" name="password" autocomplete="new-password" placeholder="${smtp.hasPassword ? '已设置，留空不修改' : '未设置'}"></label>
        </div>
        <label class="field"><span>发件邮箱</span><input class="input" name="from" value="${smtp.from}" placeholder="no-reply@example.com"><small class="muted">发件人名称自动使用站点名称</small></label>
        <div class="row wrap"><button class="btn primary" type="submit">保存</button><button class="btn" type="button" data-smtp-test>${raw(icons.mail)}发送测试邮件</button>
          ${smtp.updatedAt ? html`<span class="small muted">更新于 ${fmtDate(smtp.updatedAt)}</span>` : ''}</div>
      </form>

      <form class="panel panel-pad form" data-currencies>
        <h2>币种</h2>
        <p class="small muted">用户开卡和钱包充值可选的币种。关闭某个币种不影响已有的卡和余额。</p>
        <div class="field"><span>开卡币种</span>${curBoxes('card', cu.card)}</div>
        <div class="field"><span>充值币种</span>${curBoxes('deposit', cu.configured, (c) => (onGateways.length && !cu.gatewaySupports.includes(c) ? html` <small class="muted">（已启用的网关都不支持）</small>` : ''))}
          <small class="muted">${onGateways.length ? `已启用：${onGateways.map((g) => `${GATEWAY_NAME[g.name] ?? g.name}（${g.currencies.join(' / ') || '无'}）`).join('，')}；网关不支持的币种不会出现在该支付方式下。` : '当前没有启用的支付网关。'}充值币种最好也开放开卡，否则充进来的余额无法用于开卡。</small></div>
        <div class="row wrap"><button class="btn primary" type="submit">保存</button>${cu.updatedAt ? html`<span class="small muted">更新于 ${fmtDate(cu.updatedAt)}</span>` : ''}</div>
      </form>

      <form class="panel panel-pad form" data-cards>
        <h2>开卡数量与额度</h2>
        <p class="small muted">每个用户最多同时持有的卡片数，普通卡和一次性卡分开计数（已注销、开卡失败的不计）。可在用户详情里单独设置。</p>
        <div class="fields-2">
          <label class="field"><span>普通卡默认上限（0 = 不限）</span><input class="input" name="defaultMaxCards" inputmode="numeric" value="${cards.defaultMaxCards}"></label>
          <label class="field"><span>一次性卡默认上限（0 = 不限）</span><input class="input" name="defaultMaxSingleUseCards" inputmode="numeric" value="${cards.defaultMaxSingleUseCards}"></label>
        </div>
        <h3 class="form-section">默认开卡额度</h3>
        <p class="small muted">按卡币种计。预存卡：开卡划入的额度，以及充值后的卡内总额；钱包扣款卡：累计上限（未设则为单笔限额）。卡产品可单独设置，优先于这里。</p>
        <div><b class="small">普通卡</b>${rangeFields('regular', cards.regular, { min: 0, max: 0 })}</div>
        <div><b class="small">一次性卡</b>${rangeFields('singleUse', cards.singleUse, { min: 0, max: 0 })}</div>
        <div class="row"><button class="btn primary" type="submit">保存</button></div>
      </form>

      <form class="panel panel-pad form" data-bep>
        <div class="row between"><h2>支付网关 · BEpusdt</h2>${gwPill('bepusdt')}</div>
        <p class="small muted">用户充值时在 BEpusdt 下单，链上到账后 BEpusdt 回调本平台，验签通过即入账。BEpusdt 需要能访问下方回调地址。</p>
        <label class="check"><input type="checkbox" name="enabled" ${b.enabled ? 'checked' : ''}> 启用</label>
        <div class="fields-2">
          <label class="field"><span>API 地址</span><input class="input" name="baseUrl" value="${b.baseUrl}" placeholder="https://pay.example.com"></label>
          <label class="field"><span>对接令牌</span><input class="input" type="password" name="token" autocomplete="new-password" placeholder="${b.hasToken ? '已设置，留空不修改' : '未设置'}"></label>
        </div>
        <div class="fields-2">
          <label class="field"><span>收款币种 / 网络</span><select class="input" name="tradeType">${TRADE_TYPES.map(([v, l]) => html`<option value="${v}" ${b.tradeType === v ? 'selected' : ''}>${l}</option>`)}</select></label>
          <label class="field"><span>订单有效期（秒，≥120）</span><input class="input" name="timeout" inputmode="numeric" value="${b.timeout}"></label>
        </div>
        <div class="fields-2">
          <div class="fields-2">
            <label class="field"><span>单笔最小到账</span><input class="input" name="min" inputmode="decimal" value="${major(b.minAmount)}"></label>
            <label class="field"><span>单笔最大到账</span><input class="input" name="max" inputmode="decimal" value="${major(b.maxAmount)}"></label>
          </div>
          <label class="field"><span>汇率（可空）</span><input class="input" name="rate" value="${b.rate}" placeholder="留空用网关汇率；如 ~1.02 表示上浮 2%"></label>
        </div>
        <div class="field"><span>回调地址（自动传给 BEpusdt）</span><div class="secret-key"><span class="mono">${b.notifyUrl}</span></div>
          <small class="muted">由 PUBLIC_BASE_URL 决定。本地 localhost 地址 BEpusdt 访问不到，联调需用公网地址或内网穿透。</small></div>
        <div class="row wrap"><button class="btn primary" type="submit">保存</button>${b.updatedAt ? html`<span class="small muted">更新于 ${fmtDate(b.updatedAt)}</span>` : ''}</div>
      </form>

      <form class="panel panel-pad form" data-epay>
        <div class="row between"><h2>支付网关 · 易支付</h2>${gwPill('epay')}</div>
        <p class="small muted">对接彩虹易支付等兼容 MD5 签名的易支付站点，用户用支付宝、微信等以人民币付款，按下方汇率折算入账。可以和 BEpusdt 同时启用，用户充值时自己选择支付方式。</p>
        <label class="check"><input type="checkbox" name="enabled" ${ep.enabled ? 'checked' : ''}> 启用</label>
        <div class="fields-2">
          <label class="field"><span>接口地址</span><input class="input" name="baseUrl" value="${ep.baseUrl}" placeholder="https://pay.example.com"></label>
          <label class="field"><span>对接方式</span><select class="input" name="mode">
            <option value="submit" ${ep.mode === 'submit' ? 'selected' : ''}>页面跳转（submit.php，兼容性最好）</option>
            <option value="mapi" ${ep.mode === 'mapi' ? 'selected' : ''}>API 下单（mapi.php，可直接出二维码）</option></select></label>
        </div>
        <div class="fields-2">
          <label class="field"><span>商户 ID</span><input class="input" name="pid" value="${ep.pid}" autocomplete="off"></label>
          <label class="field"><span>商户密钥</span><input class="input" type="password" name="key" autocomplete="new-password" placeholder="${ep.hasKey ? '已设置，留空不修改' : '未设置'}"></label>
        </div>
        <div class="field"><span>支付方式（按勾选顺序展示，需易支付站点已开通）</span><div class="row wrap">${ep.typeChoices.map((t) => html`<label class="check"><input type="checkbox" name="types" value="${t}" ${ep.types.includes(t) ? 'checked' : ''}> ${EPAY_TYPE[t] ?? t}</label>`)}</div></div>
        <div class="field"><span>汇率（1 单位钱包币种 = 多少人民币；留空 = 该币种不能用易支付充值）</span>
          <div class="fields-3">${cu.choices.map((c) => html`<label class="field"><span>${c}</span><input class="input" name="rate_${c}" inputmode="decimal" value="${ep.rates[c] ?? ''}" placeholder="${c === 'USD' ? '如 7.25' : ''}"></label>`)}</div>
          <small class="muted">固定汇率，不会自动更新，请按需调整。下单时按当时的汇率算出人民币金额并固定在订单上。</small></div>
        <div class="fields-2">
          <div class="fields-2">
            <label class="field"><span>单笔最小到账</span><input class="input" name="min" inputmode="decimal" value="${major(ep.minAmount)}"></label>
            <label class="field"><span>单笔最大到账</span><input class="input" name="max" inputmode="decimal" value="${major(ep.maxAmount)}"></label>
          </div>
          <label class="field"><span>订单有效期（分钟）</span><input class="input" name="timeoutMinutes" inputmode="numeric" value="${ep.timeoutMinutes}"></label>
        </div>
        <div class="field"><span>异步通知地址（自动传给易支付）</span><div class="secret-key"><span class="mono">${ep.notifyUrl}</span></div>
          <small class="muted">由 PUBLIC_BASE_URL 决定，易支付服务器需要能访问到（GET 或 POST 均可）。付款后用户浏览器回到 ${ep.returnUrl}，带签名的结果也会被处理，作为通知丢失时的兜底。</small></div>
        <div class="row wrap"><button class="btn primary" type="submit">保存</button>${ep.updatedAt ? html`<span class="small muted">更新于 ${fmtDate(ep.updatedAt)}</span>` : ''}</div>
      </form>
    </div>`);

  const save = async (form, path, body) => {
    const btn = $('button[type=submit]', form);
    await withBusy(btn, async () => {
      const r = await guarded(() => adminApi('POST', path, body));
      if (r) { toast('已保存', 'success'); rerender(); }
    });
  };
  const brf = $('[data-branding]', root);
  let iconChange; // undefined = keep, null = remove, base64 = new file
  brf.icon.addEventListener('change', () => {
    const file = brf.icon.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024) { brf.icon.value = ''; return toast('图标不能超过 256 KB', 'error'); }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      iconChange = url.slice(url.indexOf(',') + 1);
      $('[data-icon-preview]', brf).src = url;
      $('[data-icon-note]', brf).textContent = `待保存：${file.name}，${Math.ceil(file.size / 1024)} KB`;
    };
    reader.readAsDataURL(file);
  });
  $('[data-icon-remove]', brf)?.addEventListener('click', () => {
    iconChange = null;
    brf.icon.value = '';
    $('[data-icon-preview]', brf).src = '/assets/favicon.svg';
    $('[data-icon-note]', brf).textContent = '保存后恢复默认图标';
  });
  brf.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = { siteName: brf.siteName.value.trim(), ...(iconChange !== undefined ? { icon: iconChange } : {}) };
    withBusy($('button[type=submit]', brf), async () => {
      const r = await guarded(() => adminApi('POST', '/settings/branding', body));
      if (!r) return;
      toast('已保存', 'success');
      // Show the new name and icon right away in this tab (other open pages pick them up on reload).
      site.name = r.branding.name;
      site.icon = r.branding.hasIcon ? r.branding.iconUrl : '';
      document.title = document.title.replace(/^[^·]*?(?=\s·\s|$)/, site.name);
      $('link[rel="icon"]')?.setAttribute('href', r.branding.iconUrl);
      brand = brandHtml(icons.settings, ' 管理后台');
      for (const el of $$('.brand')) el.outerHTML = String(brand);
      rerender();
    }).catch((ex) => toast(ex.message, 'error'));
  });
  const sf = $('[data-smtp]', root);
  sf.addEventListener('submit', (e) => {
    e.preventDefault();
    save(sf, '/settings/smtp', {
      enabled: sf.enabled.checked, host: sf.host.value.trim(), port: Number(sf.port.value), secure: sf.secure.value === '1',
      user: sf.user.value.trim(), from: sf.from.value.trim(), ...(sf.password.value ? { password: sf.password.value } : {}),
    }).catch((ex) => toast(ex.message, 'error'));
  });
  sf.port.addEventListener('change', () => { if (sf.port.value === '465') sf.secure.value = '1'; else if (['587', '25'].includes(sf.port.value)) sf.secure.value = '0'; });
  const test = $('[data-smtp-test]', root);
  test.addEventListener('click', () => openSheet({
    title: '发送测试邮件',
    submitLabel: '发送',
    body: html`<div class="form"><p class="small muted">使用已保存的配置发送（未保存的修改不生效）。</p>
      <label class="field"><span>收件人</span><input class="input" name="to" type="email" value="${state.me.user.email}"></label></div>`,
    async onSubmit(form) {
      const r = await guarded(() => adminApi('POST', '/settings/smtp/test', { to: form.to.value.trim() }));
      if (!r) throw new Error('需要完成二次验证');
      toast('测试邮件已发送', 'success');
    },
  }));
  const cuf = $('[data-currencies]', root);
  cuf.addEventListener('submit', (e) => {
    e.preventDefault();
    const pick = (n) => $$(`input[name=${n}]:checked`, cuf).map((i) => i.value);
    const card = pick('card');
    const deposit = pick('deposit');
    if (!card.length) return toast('至少开放一个开卡币种', 'error');
    if (!deposit.length) return toast('至少开放一个充值币种', 'error');
    save(cuf, '/settings/currencies', { card, deposit }).catch((ex) => toast(ex.message, 'error'));
  });
  const cf = $('[data-cards]', root);
  cf.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = Number(cf.defaultMaxCards.value);
    const nSu = Number(cf.defaultMaxSingleUseCards.value);
    if (![n, nSu].every((x) => Number.isInteger(x) && x >= 0)) return toast('卡片数量请输入 0 或正整数', 'error');
    let regular, singleUse;
    try {
      regular = readRange(cf, 'regular', '普通卡', false);
      singleUse = readRange(cf, 'singleUse', '一次性卡', false);
    } catch (ex) { return toast(ex.message, 'error'); }
    save(cf, '/settings/cards', { defaultMaxCards: n, defaultMaxSingleUseCards: nSu, regular, singleUse }).catch((ex) => toast(ex.message, 'error'));
  });
  const bf = $('[data-bep]', root);
  bf.addEventListener('submit', (e) => {
    e.preventDefault();
    const minAmount = toMinor(bf.min.value, 'USD');
    const maxAmount = toMinor(bf.max.value, 'USD');
    if (!(minAmount > 0) || !(maxAmount > 0)) return toast('请填写有效的金额范围', 'error');
    save(bf, '/settings/bepusdt', {
      enabled: bf.enabled.checked, baseUrl: bf.baseUrl.value.trim(), tradeType: bf.tradeType.value, timeout: Number(bf.timeout.value),
      currencies: b.currencies, minAmount, maxAmount, rate: bf.rate.value.trim(), ...(bf.token.value ? { token: bf.token.value } : {}),
    }).catch((ex) => toast(ex.message, 'error'));
  });
  bindEpayForm(root, save, cu);
}

function bindEpayForm(root, save, cu) {
  const ef = $('[data-epay]', root);
  ef.addEventListener('submit', (e) => {
    e.preventDefault();
    const minAmount = toMinor(ef.min.value, 'USD');
    const maxAmount = toMinor(ef.max.value, 'USD');
    if (!(minAmount > 0) || !(maxAmount > 0)) return toast('请填写有效的金额范围', 'error');
    const types = [...ef.querySelectorAll('input[name=types]:checked')].map((i) => i.value);
    if (!types.length) return toast('至少开放一种支付方式', 'error');
    const rates = Object.fromEntries(cu.choices.map((c) => [c, ef[`rate_${c}`].value.trim()]));
    const bad = Object.entries(rates).find(([, r]) => r && !(/^[0-9]+(\.[0-9]{1,6})?$/.test(r) && Number(r) > 0));
    if (bad) return toast(`${bad[0]} 汇率格式不正确`, 'error');
    save(ef, '/settings/epay', {
      enabled: ef.enabled.checked, baseUrl: ef.baseUrl.value.trim(), mode: ef.mode.value, pid: ef.pid.value.trim(), types, rates,
      timeoutMinutes: Number(ef.timeoutMinutes.value), minAmount, maxAmount, ...(ef.key.value ? { key: ef.key.value } : {}),
    }).catch((ex) => toast(ex.message, 'error'));
  });
}

async function emailsPage(root, _p, stale) {
  const to = q().get('to') ?? '';
  const r = await adminApi('GET', withQuery('/emails', { to }));
  if (stale()) return;
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>邮件</h1><p class="sub muted small">最近 100 封。为安全起见，后台不显示邮件正文和验证码。</p></div></div>
    <form class="filters" data-search><input class="input" name="to" value="${to}" placeholder="收件人邮箱（精确匹配）"><button class="btn" type="submit">筛选</button></form>
    <div class="panel">${table(['时间', '收件人', '类型', '主题', '状态'],
      r.items.map((m) => html`<tr><td>${fmtDate(m.createdAt)}</td><td>${m.to}</td><td>${MAIL[m.purpose] ?? m.purpose}</td><td class="wrap">${m.subject}</td>
        <td>${pill(STATUS_MAIL[m.status] ?? [m.status, ''])}${m.error ? html` <span class="small muted" title="${m.error}">${m.error.slice(0, 40)}</span>` : ''}</td></tr>`))}</div>`);
  $('[data-search]', root).addEventListener('submit', (e) => { e.preventDefault(); go(withQuery('/emails', { to: e.target.to.value.trim() })); });
}

const ACTION = {
  'kyc.view': '查看实名资料', 'kyc.view_document': '查看证件照片', 'kyc.approve': '实名通过', 'kyc.reject': '实名驳回', 'kyc.revoke': '撤销实名', 'kyc.sync': '重新提交实名到渠道',
  'wallet.adjust': '调整余额', 'user.disable': '停用用户', 'user.enable': '启用用户', 'card.freeze': '冻结卡片', 'card.unfreeze': '解冻卡片', 'card.close': '注销卡片', 'card.limits': '调整卡片额度', 'card.delete': '删除失败卡片', 'coupon.create': '新建优惠券', 'coupon.update': '修改优惠券', 'coupon.enable': '启用优惠券', 'coupon.disable': '停用优惠券', 'user.referral': '修改分佣设置', 'settings.branding': '修改站点名称 / 图标',
  'transaction.resolve': '处理交易', 'product.create': '新建产品', 'product.update': '修改产品', 'fee_rule.upsert': '设置费率', 'fee_rule.delete': '删除费率',
  'user.max_cards': '设置卡片上限', 'deposit.mark_paid': '手动确认充值', 'settings.smtp': '修改 SMTP', 'settings.smtp_test': '发送测试邮件',
  'settings.cards': '修改开卡数量', 'settings.bepusdt': '修改 BEpusdt', 'settings.epay': '修改易支付', 'settings.currencies': '修改币种',
  'channel.create': '新增渠道', 'channel.update': '修改渠道', 'channel.enable': '启用渠道', 'channel.disable': '停用渠道', 'channel.default': '设置默认渠道', 'channel.delete': '删除渠道',
};

async function auditPage(root, _p, stale) {
  const offset = Number(q().get('offset') ?? 0);
  const limit = 50;
  const r = await adminApi('GET', withQuery('/audit', { limit, offset }));
  if (stale()) return;
  const short = (d) => (d ? JSON.stringify(d).slice(0, 160) : '');
  root.innerHTML = String(html`
    <div class="page-head"><div><h1>审计日志</h1><p class="sub muted small">所有后台操作，不可修改</p></div></div>
    <div class="panel">${table(['时间', '管理员', '操作', '对象', '详情', 'IP'],
      r.items.map((e) => html`<tr><td>${fmtDate(e.createdAt)}</td><td>${e.adminEmail ?? e.adminId}</td><td><b>${ACTION[e.action] ?? e.action}</b></td>
        <td>${e.targetType === 'user' ? html`<a href="#/users/${e.targetId}">用户</a>` : e.targetType ?? ''} <span class="muted mono small">${(e.targetId ?? '').slice(0, 8)}</span></td>
        <td class="wrap small mono muted">${short(e.detail)}</td><td class="small muted">${e.ip ?? ''}</td></tr>`))}
      ${pager(r.total, limit, offset, '/audit', {})}</div>`);
}

// =====================================================================
// login / forbidden
// =====================================================================
function renderLogin() {
  app.innerHTML = String(html`
    <div class="center-page">
      <form class="panel panel-pad center-box form login-box" novalidate>
        ${brand}
        <div><h2>管理员登录</h2><p class="muted small">仅限平台运营人员</p></div>
        <label class="field"><span>邮箱</span><input class="input" type="email" name="email" autocomplete="username" required></label>
        <label class="field"><span>密码</span><input class="input" type="password" name="password" autocomplete="current-password" required></label>
        <p class="form-error" data-error></p>
        <button class="btn primary lg block" type="submit">登录</button>
        <a class="small muted" href="/">返回用户端</a>
      </form></div>`);
  const form = $('form', app);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('[type=submit]', form);
    btn.classList.add('loading');
    try {
      await api('POST', '/auth/login', { email: form.email.value.trim(), password: form.password.value });
      await loadMe();
      app.innerHTML = '';
      route();
    } catch (ex) {
      $('[data-error]', form).textContent = ex.message;
    } finally {
      btn.classList.remove('loading');
    }
  });
}

function renderForbidden() {
  app.innerHTML = String(html`<div class="center-page"><div class="panel panel-pad center-box">
    <div class="big-ico bad">${raw(icons.lock)}</div><h2>没有管理员权限</h2><p class="muted">当前登录账户 ${state.me.user.email} 不是管理员。</p>
    <a class="btn primary block" href="/">返回用户端</a><button class="btn block" data-logout>切换账户</button></div></div>`);
  $('[data-logout]', app).addEventListener('click', logout);
}

(async () => {
  try { await loadMe(); } catch (e) { toast(e.message, 'error'); }
  route();
})();
