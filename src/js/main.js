// 简账前端主程序：状态、页面渲染、弹窗与所有交互
// 桌面端（Windows）为只读看板，只拉取展示、不能改写或上传；安卓端为完整记账主端。

import {
  invoke, hasTauri, androidBridge, secretGet, secretSet, saveTextFile, pickTextFile, notifyNativeTheme,
} from './api.js';
import {
  escapeHtml, yuanToCents, fmtNumber, fmtYuan, nowLocalDateTime, currentMonth, monthLabel,
  shiftMonth, daysInMonth, weekdayCn, formatTimeShort, formatSyncTime, fileStamp, safeColor,
  typeLabel, accountKindLabel, pad2,
} from './utils.js';
import { toast, openModal, closeModal, modalShell, confirmDialog, promptDialog } from './ui.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// 老版简记 7 套配色 + 跟随系统（与简记、简表、简聊、简压同一套主题表）
const THEME_LABEL = {
  follow: '跟随系统', white: '纯净素白', yellow: '护眼米黄', green: '淡豆沙绿',
  chinared: '淡中国红', purple: '沉敛暗紫', black: '深邃暗黑', inkgreen: '墨绿护眼',
};
const THEME_ORDER = ['follow', 'white', 'yellow', 'green', 'chinared', 'purple', 'black', 'inkgreen'];
const DARK_THEMES = ['black', 'purple', 'inkgreen'];
const DEFAULT_DAV = 'https://dav.jianguoyun.com/dav';
const FX_EGG_KEY = 'jiancai.fxEgg.v1';
const SYNC_INTERVAL_OPTIONS = [
  { value: 0, label: '关闭（只手动）' },
  { value: 15, label: '每 15 分钟' },
  { value: 30, label: '每 30 分钟' },
  { value: 60, label: '每 1 小时' },
  { value: 180, label: '每 3 小时' },
  { value: 1440, label: '每天一次' },
];

const S = {
  info: null,
  desktop: false,
  snapshot: null,
  tab: 'home',
  homeMonth: currentMonth(),
  themePref: 'follow',
  record: newRecordState(),
  ledger: { q: '', type: 'all', month: '' },
  stats: {
    month: currentMonth(),
    kind: 'expense',
    lineStyle: localStorage.getItem('jiancai.statsLineStyle') === 'straight' ? 'straight' : 'smooth',
  },
  analysis: { month: currentMonth(), year: new Date().getFullYear() },
  calendar: { month: currentMonth(), day: nowLocalDateTime().slice(0, 10), returnTab: 'home' },
  budgetRingMode: localStorage.getItem('jiancai.budgetRingMode') === 'percent' ? 'percent' : 'amount',
  hideAssets: localStorage.getItem('jiancai.hideAssets') === '1',
  syncing: false,
  syncTimer: null,
  nextSyncAt: 0,
  recordClockTimer: null,
  secretFlags: { hasPass: false, hasSyncPass: false },
  charts: [],
};

function newRecordState() {
  return {
    type: 'expense', categoryId: null, accountId: null, toAccountId: null,
    time: nowLocalDateTime(), timeAuto: true, note: '', editingId: null, amount: '', terms: [],
  };
}

// ---------- 数据计算 ----------

const activeAccounts = () => (S.snapshot?.accounts || []).filter((a) => !a.deleted_at);
const activeCategories = (kind) => (S.snapshot?.categories || []).filter((c) => !c.deleted_at && (!kind || c.kind === kind));
const activeTxs = () => (S.snapshot?.transactions || []).filter((t) => !t.deleted_at);
const txSortedDesc = () => activeTxs().slice().sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.id < b.id ? 1 : -1));

function accountMap() {
  const map = new Map();
  for (const a of S.snapshot?.accounts || []) map.set(a.id, a);
  return map;
}
function categoryMap() {
  const map = new Map();
  for (const c of S.snapshot?.categories || []) map.set(c.id, c);
  return map;
}
function accountById(id) { return accountMap().get(id); }
function categoryById(id) { return categoryMap().get(id); }

function accountBalances() {
  const map = new Map();
  for (const a of activeAccounts()) map.set(a.id, a.initial_cents || 0);
  for (const t of activeTxs()) {
    if (t.type === 'income') {
      map.set(t.account_id, (map.get(t.account_id) || 0) + t.amount_cents);
    } else if (t.type === 'expense') {
      map.set(t.account_id, (map.get(t.account_id) || 0) - t.amount_cents);
    } else if (t.type === 'transfer') {
      map.set(t.account_id, (map.get(t.account_id) || 0) - t.amount_cents);
      if (t.to_account_id) map.set(t.to_account_id, (map.get(t.to_account_id) || 0) + t.amount_cents);
    }
  }
  return map;
}

function totals() {
  const bal = accountBalances();
  let assets = 0, liabilities = 0;
  for (const a of activeAccounts()) {
    const v = bal.get(a.id) || 0;
    if (v >= 0) assets += v; else liabilities += -v;
  }
  return { assets, liabilities, net: assets - liabilities };
}

function monthSummary(ym) {
  let expense = 0, income = 0, transfer = 0, count = 0;
  for (const t of activeTxs()) {
    if (!t.time.startsWith(ym + '-')) continue;
    count += 1;
    if (t.type === 'expense') expense += t.amount_cents;
    else if (t.type === 'income') income += t.amount_cents;
    else if (t.type === 'transfer') transfer += t.amount_cents;
  }
  return { expense, income, transfer, net: income - expense, count };
}

function getBudget(month) {
  return (S.snapshot?.budgets || []).find((b) => b.month === month) || null;
}

function txTitle(t) {
  if (t.type === 'transfer') {
    const to = accountById(t.to_account_id);
    return `转账到${to ? to.name : '未知账户'}`;
  }
  const c = categoryById(t.category_id);
  return c ? c.name : '未分类';
}

function txIcon(t) {
  if (t.type === 'transfer') return { icon: '转', color: cssVar('--transfer') || '#c77d00' };
  const c = categoryById(t.category_id);
  return { icon: c?.icon || '类', color: safeColor(c?.color, '#2f699e') };
}

function txAmountClass(t) {
  return t.type === 'income' ? 'income-text' : t.type === 'expense' ? 'expense-text' : 'transfer-text';
}

function txAmountText(t, signed = true) {
  if (!signed) return fmtYuan(t.amount_cents);
  if (t.type === 'expense') return `-${fmtYuan(t.amount_cents)}`;
  if (t.type === 'income') return `+${fmtYuan(t.amount_cents)}`;
  return fmtYuan(t.amount_cents);
}

function txSubLine(t, withTime = true) {
  const parts = [];
  if (withTime) parts.push(formatTimeShort(t.time));
  const acc = accountById(t.account_id);
  parts.push(acc ? acc.name : '未知账户');
  if (t.note) parts.push(t.note);
  return parts.join(' · ');
}

// ---------- 启动 ----------

// 首帧就绪通知：桌面端窗口以 visible=false 创建，Rust 侧等收到 frontend_ready 才 show，
// 这样第一眼看到的就是画好的界面，不会先闪一帧白底/米黄（启动闪白）。
let readyNotified = false;
function notifyFrontendReady() {
  if (readyNotified) return;
  readyNotified = true;
  try { invoke('frontend_ready').catch(() => {}); } catch (e) {}
}
function notifyFrontendReadyAfterPaint() {
  requestAnimationFrame(() => requestAnimationFrame(notifyFrontendReady));
}

async function boot() {
  // 兜底：脚本或账本加载异常时也不让窗口一直藏着
  setTimeout(notifyFrontendReady, 1200);
  if (!hasTauri()) {
    renderBootError('请通过“简账”应用打开\n浏览器里不能直接访问本地账本。');
    notifyFrontendReadyAfterPaint();
    return;
  }
  try {
    S.info = await invoke('app_info');
    S.desktop = !!S.info.read_only;
    S.snapshot = await invoke('ledger_load');
    if (!S.desktop) S.tab = 'record';
    const pref = S.snapshot.meta?.ui_theme || localStorage.getItem('jiancai.theme.v1') || 'follow';
    applyThemePref(pref, false);
    await refreshSecretFlags();
    renderTabs();
    bindStaticEvents();
    renderAll(false);
    // 主题与首屏内容已经提交绘制，通知后端显示窗口
    notifyFrontendReadyAfterPaint();
    // 默认只手动同步；用户开启定时同步后才按设定间隔自动执行（不在打开应用时自动同步）
    setupSyncTimer(true);
    startRecordClock();
  } catch (e) {
    console.error(e);
    renderBootError(`打开账本失败：${e?.message || e}`);
    notifyFrontendReadyAfterPaint();
  }
}

function renderBootError(msg) {
  const view = $('#view');
  if (!view) return;
  view.innerHTML = `<div class="error-box">
    <div class="loading-title">暂时打不开</div>
    <div class="loading-sub" style="white-space:pre-wrap">${escapeHtml(msg)}</div>
    <button type="button" class="btn primary" id="boot-retry">重试</button>
  </div>`;
  const b = $('#boot-retry');
  if (b) b.addEventListener('click', () => location.reload());
}

function bindStaticEvents() {
  const pill = $('#sync-pill');
  if (pill) pill.addEventListener('click', () => switchTab('settings'));
  const banner = $('#conflict-banner');
  if (banner) {
    banner.addEventListener('click', openConflictModal);
    banner.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openConflictModal(); } });
  }
  const calBtn = $('#btn-calendar');
  if (calBtn) calBtn.addEventListener('click', () => openCalendar());
  const meBtn = $('#btn-me');
  if (meBtn) meBtn.addEventListener('click', () => switchTab('settings'));
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', () => {
      if (S.themePref === 'follow') {
        applyThemePref('follow', false);
        if (S.tab === 'stats') renderAll(true);
      }
    });
  }
  window.addEventListener('resize', () => {
    for (const c of S.charts) { try { c.resize(); } catch { /* 忽略 */ } }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refreshAutoRecordTime();
    maybeRunScheduledSync();
  });
  if (!S.desktop) bindFxLongPressEvents();
}

async function refreshSecretFlags() {
  try {
    const [p, sp] = await Promise.all([secretGet('webdav_pass'), secretGet('sync_pass')]);
    S.secretFlags.hasPass = !!p;
    S.secretFlags.hasSyncPass = !!sp;
  } catch {
    S.secretFlags.hasPass = false;
    S.secretFlags.hasSyncPass = false;
  }
}

// ---------- 主题 ----------

function normalizeThemePref(pref) {
  // 兼容旧版：light → white，dark → black；未知值回落到跟随系统
  if (pref === 'light') return 'white';
  if (pref === 'dark') return 'black';
  return (pref === 'follow' || Object.prototype.hasOwnProperty.call(THEME_LABEL, pref)) ? pref : 'follow';
}

function resolveTheme(pref) {
  const p = normalizeThemePref(pref);
  if (p === 'follow') return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'black' : 'white';
  return p;
}

function themeMiniWindowHtml() {
  return '<span class="tp-win">'
    + '<span class="tp-title"><i></i><i></i><i></i></span>'
    + '<span class="tp-toolbar"><u></u><u></u><u></u></span>'
    + '<span class="tp-tabs"><b class="on"></b><b></b></span>'
    + '<span class="tp-editor"><em class="l1"></em><em class="l2"></em><em class="l3"></em><em class="l4"></em><em class="l5"></em></span>'
    + '<span class="tp-status"></span>'
    + '</span>';
}

function themeCardHtml(v) {
  const label = THEME_LABEL[v] || v;
  const preview = v === 'follow'
    ? '<span class="theme-preview theme-preview-follow" aria-hidden="true">'
      + '<span class="tp-half" data-theme="white">' + themeMiniWindowHtml() + '</span>'
      + '<span class="tp-half" data-theme="black">' + themeMiniWindowHtml() + '</span></span>'
    : '<span class="theme-preview" data-theme="' + v + '" aria-hidden="true">' + themeMiniWindowHtml() + '</span>';
  return '<button type="button" class="theme-card" data-action-theme="' + v + '" title="' + label + '" aria-pressed="false">'
    + preview + '<span class="theme-card-name">' + label + '</span></button>';
}

function applyThemePref(pref, persist = true) {
  pref = normalizeThemePref(pref);
  S.themePref = pref;
  const resolved = resolveTheme(pref);
  const isDark = DARK_THEMES.includes(resolved);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = pref;
  document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  try { localStorage.setItem('jiancai.theme.v1', pref); } catch { /* 忽略 */ }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--ui-bg').trim();
    meta.setAttribute('content', bg || (isDark ? '#16161a' : '#ffffff'));
  }
  notifyNativeTheme(isDark);
  if (persist && S.snapshot) {
    S.snapshot.meta = S.snapshot.meta || {};
    S.snapshot.meta.ui_theme = pref;
    invoke('meta_set', { key: 'ui_theme', value: pref }).then((snap) => {
      if (snap) S.snapshot = snap;
    }).catch((e) => toast('保存主题失败：' + (e?.message || e), 'error'));
  }
}

async function cycleTheme() {
  const idx = THEME_ORDER.indexOf(normalizeThemePref(S.themePref));
  const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length];
  applyThemePref(next, true);
  toast(`主题：${THEME_LABEL[next]}`);
  renderAll(true);
}

function themeLabelOfResolved(pref = S.themePref) {
  const p = normalizeThemePref(pref);
  const resolved = resolveTheme(p);
  return p === 'follow' ? `跟随系统（当前：${THEME_LABEL[resolved]}）` : THEME_LABEL[resolved];
}

// ---------- 顶栏与路由 ----------

function tabsConfig() {
  return S.desktop
    ? [
      { id: 'home', label: '看板' }, { id: 'ledger', label: '流水' }, { id: 'stats', label: '统计' },
      { id: 'analysis', label: '分析' }, { id: 'assets', label: '资产' }, { id: 'settings', label: '我的' },
    ]
    : [
      { id: 'home', label: '首页' }, { id: 'record', label: '记账' }, { id: 'stats', label: '统计' },
      { id: 'analysis', label: '分析' }, { id: 'assets', label: '资产' }, { id: 'settings', label: '我的' },
    ];
}

function navIcon(id) {
  const open = '<svg class="bn-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  if (id === 'home') return `${open}<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5"/><path d="M9.5 21v-6h5v6"/></svg>`;
  if (id === 'stats') return `${open}<path d="M4 20V11"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M21 20H3"/></svg>`;
  if (id === 'analysis') return `${open}<path d="M4 18V9"/><path d="M10 18V5"/><path d="M16 18v-6"/><path d="M21 18H3"/><path d="M5 6.5c3-3 6 0 9-2s4-2 5-2"/></svg>`;
  if (id === 'assets') return `${open}<rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18"/><path d="M15.5 15h2.5"/></svg>`;
  return `${open}<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>`;
}

function renderTabs() {
  const app = $('#app');
  if (app) app.classList.toggle('desktop', !!S.desktop);
  const nav = $('#tabs');
  const bottom = $('#bottom-nav');
  if (nav) {
    if (S.desktop) {
      nav.innerHTML = tabsConfig().map((t) =>
        `<button type="button" class="tab" role="tab" data-tab="${t.id}">${escapeHtml(t.label)}</button>`
      ).join('');
      $$('.tab', nav).forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    } else {
      nav.innerHTML = '';
    }
  }
  if (bottom) {
    if (S.desktop) {
      bottom.innerHTML = '';
      bottom.classList.add('hidden');
    } else {
      bottom.classList.remove('hidden');
      bottom.innerHTML = [
        `<button type="button" class="bn-item" data-tab="home">${navIcon('home')}<span>首页</span></button>`,
        `<button type="button" class="bn-item" data-tab="stats">${navIcon('stats')}<span>统计</span></button>`,
        '<button type="button" class="bn-plus" data-tab="record" aria-label="记账"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>',
        `<button type="button" class="bn-item" data-tab="assets">${navIcon('assets')}<span>资产</span></button>`,
        `<button type="button" class="bn-item" data-tab="analysis">${navIcon('analysis')}<span>分析</span></button>`,
      ].join('');
      $$('[data-tab]', bottom).forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    }
  }
  const sub = $('#brand-sub');
  if (sub) {
    sub.textContent = S.desktop ? `Windows 只读看板 · v${S.info?.version || '2027.1.2'}` : `安卓主端 · v${S.info?.version || '2027.1.2'}`;
  }
  updateHeader();
}

function switchTab(tab) {
  const allowed = tabsConfig().map((t) => t.id);
  if (!allowed.includes(tab)) tab = 'home';
  if (tab === 'record' && S.desktop) tab = 'home';
  S.tab = tab;
  renderAll(false);
}

function openCalendar(ym = '', day = '') {
  if (S.tab !== 'calendar') S.calendar.returnTab = S.tab;
  const targetMonth = ym || currentMonth();
  const today = nowLocalDateTime().slice(0, 10);
  S.calendar.month = targetMonth;
  if (day && day.startsWith(targetMonth + '-')) S.calendar.day = day;
  else if (targetMonth === currentMonth()) S.calendar.day = today;
  else S.calendar.day = `${targetMonth}-01`;
  S.tab = 'calendar';
  renderAll(false);
}

function disposeCharts() {
  for (const c of S.charts) { try { c.dispose(); } catch { /* 忽略 */ } }
  S.charts = [];
}

function updateHeader() {
  const app = $('#app');
  if (app) {
    app.classList.toggle('desktop', !!S.desktop);
    app.classList.toggle('is-record', !S.desktop && S.tab === 'record');
    app.classList.toggle('is-calendar', S.tab === 'calendar');
  }
  $$('.tab').forEach((b) => {
    const active = b.dataset.tab === S.tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $$('.bn-item').forEach((b) => {
    const active = b.dataset.tab === S.tab;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  const pill = $('#sync-pill');
  if (pill) {
    const last = S.snapshot?.meta?.last_sync_at;
    pill.classList.remove('ok', 'warn', 'busy');
    pill.title = S.desktop ? '只读看板：点击去拉取云端数据' : '坚果云同步状态';
    if (S.syncing) {
      pill.textContent = S.desktop ? '拉取中…' : '同步中…';
      pill.classList.add('busy');
    } else if (last) {
      pill.textContent = `${S.desktop ? '已拉取' : '已同步'} ${formatSyncTime(last).slice(5)}`;
      pill.classList.add('ok');
    } else {
      pill.textContent = S.desktop ? '未拉取' : '未同步';
    }
  }
  const banner = $('#conflict-banner');
  if (banner) {
    const n = S.desktop ? 0 : (S.snapshot?.conflicts?.length || 0);
    if (n > 0) {
      banner.classList.remove('hidden');
      banner.textContent = `发现 ${n} 条同步冲突，已保留两份，点这里处理`;
    } else {
      banner.classList.add('hidden');
      banner.textContent = '';
    }
  }
}

function setSnapshot(snap, preserveScroll = true) {
  if (snap) S.snapshot = snap;
  renderAll(preserveScroll);
}

function renderAll(preserveScroll = true) {
  hideFxBubble();
  disposeCharts();
  updateHeader();
  const view = $('#view');
  if (!view || !S.snapshot) return;
  const scrollTop = view.scrollTop;
  let html = '';
  let after = null;
  switch (S.tab) {
    case 'record': if (!S.desktop) { html = renderRecordPage(); after = bindRecordPage; } else html = renderHomePage(); break;
    case 'ledger': html = S.desktop ? renderLedgerPage() : renderHomePage(); if (S.desktop) after = bindLedgerPage; break;
    case 'stats': html = renderStatsPage(); after = bindStatsPage; break;
    case 'analysis': html = renderAnalysisPage(); after = bindAnalysisPage; break;
    case 'calendar': html = renderCalendarPage(); after = bindCalendarPage; break;
    case 'assets': html = renderAssetsPage(); after = bindAssetsPage; break;
    case 'settings': html = renderSettingsPage(); after = bindSettingsPage; break;
    default: html = renderHomePage(); after = bindHomePage;
  }
  const isRecord = !S.desktop && S.tab === 'record';
  view.innerHTML = `<div class="page${isRecord ? ' page-record' : ''}">${html}</div>`;
  if (after) after();
  view.scrollTop = preserveScroll ? scrollTop : 0;
  bindGenericActions(view);
}

function bindGenericActions(root) {
  $$('[data-action]', root).forEach((el) => {
    const act = el.dataset.action;
    el.addEventListener('click', () => {
      switch (act) {
        case 'import-csv': if (!S.desktop) importCsvFlow(); break;
        case 'go-record': if (!S.desktop) switchTab('record'); break;
        case 'go-settings': switchTab('settings'); break;
        case 'go-assets': switchTab('assets'); break;
        case 'view-all-tx': S.desktop ? switchTab('ledger') : openLedgerModal(); break;
        case 'edit-budget': if (!S.desktop) openBudgetModal(); break;
        case 'goto-settings-sync': switchTab('settings'); setTimeout(() => { const el2 = $('#settings-sync-card'); if (el2) el2.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80); break;
        default: break;
      }
    });
  });
  $$('[data-tx-id]', root).forEach((el) => {
    el.addEventListener('click', () => openTxDetail(el.dataset.txId));
  });
}

// ---------- 外币换算彩蛋（仅安卓显示层） ----------

function parseFxRule(raw) {
  const text = String(raw || '').replace(/＝/g, '=').replace(/\s+/g, '').trim();
  if (!text) return null;
  const m = /^1([^=0-9][^=]*?)=(\d+(?:\.\d+)?)人民币$/.exec(text);
  if (!m) return null;
  const name = m[1];
  const rate = Number(m[2]);
  if (!name || !Number.isFinite(rate) || rate <= 0) return null;
  return { text: `1${name}=${m[2]}人民币`, name, rate };
}

function getFxRule() {
  if (S.desktop) return null;
  try { return parseFxRule(localStorage.getItem(FX_EGG_KEY) || ''); } catch { return null; }
}

function fxAmountAttr(cents) {
  if (S.desktop) return '';
  const n = Number(cents);
  return Number.isFinite(n) ? ` data-fx-cents="${n}"` : '';
}

function fxConvertText(cents) {
  const rule = getFxRule();
  if (!rule) return '';
  const n = Number(cents) || 0;
  const val = n / 100 / rule.rate;
  const neg = val < 0;
  const fixed = Math.abs(val).toFixed(2);
  const [intPart, fracPart] = fixed.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `约合${neg ? '-' : ''}${grouped}.${fracPart}${rule.name}`;
}

function hideFxBubble() {
  const el = document.querySelector('#fx-bubble');
  if (el) el.remove();
}

function showFxBubble(text, x, y) {
  hideFxBubble();
  const el = document.createElement('div');
  el.id = 'fx-bubble';
  el.className = 'fx-bubble';
  el.textContent = text;
  document.body.appendChild(el);
  const rect = el.getBoundingClientRect();
  let left = x - rect.width / 2;
  left = Math.max(12, Math.min(window.innerWidth - rect.width - 12, left));
  let top = y - rect.height - 18;
  if (top < 10) top = y + 26;
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  requestAnimationFrame(() => el.classList.add('show'));
}

function bindFxLongPressEvents() {
  if (S.desktop) return;
  let press = null;
  let suppressClickUntil = 0;

  const clearTimer = () => {
    if (press?.timer) clearTimeout(press.timer);
  };
  const cancel = () => {
    clearTimer();
    press = null;
    hideFxBubble();
  };

  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.target?.closest?.('[data-fx-cents]');
    if (!el) return;
    if (!getFxRule()) return;
    const cents = Number(el.dataset.fxCents);
    if (!Number.isFinite(cents)) return;
    clearTimer();
    hideFxBubble();
    const p = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, fired: false, timer: null };
    p.timer = setTimeout(() => {
      if (press !== p) return;
      const text = fxConvertText(cents);
      if (!text) return;
      p.fired = true;
      showFxBubble(text, p.startX, p.startY);
      try { navigator.vibrate?.(10); } catch { /* 忽略 */ }
    }, 450);
    press = p;
  });

  document.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.pointerId) return;
    if (Math.hypot(e.clientX - press.startX, e.clientY - press.startY) > 12) cancel();
  });

  const endPress = (e) => {
    if (!press) return;
    if (e?.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    const fired = press.fired;
    clearTimer();
    press = null;
    hideFxBubble();
    if (fired) suppressClickUntil = Date.now() + 700;
  };
  document.addEventListener('pointerup', endPress);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('scroll', hideFxBubble, true);
  document.addEventListener('contextmenu', (e) => {
    if (e.target?.closest?.('[data-fx-cents]') && getFxRule()) e.preventDefault();
  });
  document.addEventListener('click', (e) => {
    if (Date.now() <= suppressClickUntil && e.target?.closest?.('[data-fx-cents]')) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

// ---------- 首页 ----------

function txRowHtml(t, { withTime = true } = {}) {
  const ic = txIcon(t);
  return `<button type="button" class="tx-row clickable" data-tx-id="${escapeHtml(t.id)}">
    <span class="icon-badge sm" style="background:${safeColor(ic.color)}">${escapeHtml(ic.icon)}</span>
    <span class="tx-main">
      <span class="tx-title" style="display:block">${escapeHtml(txTitle(t))}</span>
      <span class="tx-sub" style="display:block">${escapeHtml(txSubLine(t, withTime))}</span>
    </span>
    <span class="tx-amount ${txAmountClass(t)}"${fxAmountAttr(Math.abs(t.amount_cents))}>${escapeHtml(txAmountText(t))}</span>
  </button>`;
}

function monthRangeShort(ym) {
  const dim = daysInMonth(ym);
  const mm = (ym || '').slice(5, 7);
  return `${mm}/01~${mm}/${pad2(dim)}`;
}

function homeDayLabel(dateStr) {
  const today = nowLocalDateTime().slice(0, 10);
  let rel = '';
  if (dateStr === today) rel = '今天';
  else {
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const ymd = `${y.getFullYear()}-${pad2(y.getMonth() + 1)}-${pad2(y.getDate())}`;
    if (dateStr === ymd) rel = '昨天';
  }
  return `${dateStr.slice(5, 10)} ${rel || weekdayCn(dateStr)}`;
}

function homeTxRowHtml(t) {
  const ic = txIcon(t);
  const acc = accountById(t.account_id);
  const cat = t.type === 'transfer' ? null : categoryById(t.category_id);
  const title = (t.note || '').trim() || txTitle(t);
  const sub = [t.time.slice(11, 16)];
  if (t.type === 'transfer') sub.push('转账');
  else if ((t.note || '').trim() && cat) sub.push(cat.name);
  return `<button type="button" class="hx-row" data-tx-id="${escapeHtml(t.id)}">
    <span class="icon-badge" style="background:${safeColor(ic.color)}">${escapeHtml(ic.icon)}</span>
    <span class="hx-main">
      <span class="hx-title">${escapeHtml(title)}</span>
      <span class="hx-sub">${escapeHtml(sub.join(' · '))}</span>
    </span>
    <span class="hx-right">
      <span class="tx-amount ${txAmountClass(t)}"${fxAmountAttr(Math.abs(t.amount_cents))}>${escapeHtml(txAmountText(t))}</span>
      ${acc ? `<span class="tx-account-pill">${escapeHtml(acc.name)}</span>` : ''}
    </span>
  </button>`;
}

function pctText(v) {
  const n = Number((Number(v) || 0).toFixed(2));
  return String(n);
}

function budgetRingHtml(budget, used, ym) {
  const total = budget.total_cents;
  const left = total - used;
  const over = left < 0;
  const remainRatio = total > 0 ? Math.min(1, Math.max(0, left / total)) : 0;
  const r = 34;
  const circ = 2 * Math.PI * r;
  const dash = circ * remainRatio;
  let daysLeft = 0;
  if (left > 0) {
    const cur = currentMonth();
    if (ym === cur) {
      const dim = daysInMonth(ym);
      const today = new Date().getDate();
      daysLeft = Math.max(1, dim - today + 1);
    } else if (ym > cur) {
      daysLeft = daysInMonth(ym);
    }
  }
  const daily = daysLeft > 0 ? Math.floor(left / daysLeft) : 0;
  const clickable = !S.desktop;
  const showPercent = S.budgetRingMode === 'percent';
  const remainPct = total > 0 ? left / total * 100 : 0;
  const overPct = total > 0 ? (-left) / total * 100 : 0;
  const centerValue = over
    ? `${showPercent ? pctText(overPct) + '%' : fmtNumber(Math.abs(left))}`
    : `${showPercent ? pctText(remainPct) + '%' : fmtNumber(left)}`;
  return `<div class="card budget-ring-card mt-12" ${clickable ? 'id="home-budget-card" role="button" tabindex="0" style="cursor:pointer"' : ''}>
    <button type="button" class="ring-wrap ring-toggle" id="home-budget-ring" title="点击切换剩余金额 / 剩余比例" aria-label="切换显示剩余金额或剩余比例">
      <svg viewBox="0 0 92 92" class="ring-svg" aria-hidden="true">
        <circle cx="46" cy="46" r="${r}" class="ring-track"></circle>
        <circle cx="46" cy="46" r="${r}" class="ring-bar ${over ? 'over' : ''}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${(circ - dash).toFixed(2)}"></circle>
      </svg>
      <span class="ring-center"><small>${over ? '已超' : '剩余'}</small><b class="ring-center-num ${over ? 'expense-text' : ''}">${centerValue}</b></span>
    </button>
    <div class="ring-info">
      <div class="ring-main"><span>${over ? '已超预算' : '剩余'}</span><b class="${over ? 'expense-text' : ''}">${fmtYuan(Math.abs(left))}</b></div>
      <div class="ring-line">月总预算 <b>${fmtYuan(total)}</b></div>
      <div class="ring-line">剩余日均 <b>${left > 0 && daysLeft > 0 ? fmtYuan(daily) : '—'}</b></div>
      ${!S.desktop ? '<span class="btn-link ring-link">调整预算</span>' : ''}
      <span class="ring-switch-note">点圆环切换金额 / 比例</span>
    </div>
  </div>`;
}

function renderHomePage() {
  const all = activeTxs();
  const empty = all.length === 0;
  const total = totals();
  const m = S.homeMonth || currentMonth();
  const sum = monthSummary(m);
  const budget = getBudget(m);
  const monthTxs = txSortedDesc().filter((t) => t.time.startsWith(m + '-'));
  const period = m === currentMonth() ? '本月' : `${Number(m.slice(5, 7))}月`;

  let html = `<div class="page-head">
    <div><div class="page-title">${S.desktop ? '财务看板' : '首页'}</div>
    <div class="page-sub">${escapeHtml(monthLabel(m))}${S.desktop ? ' · 只读看板' : ''}</div></div>
    <div class="page-head-right">
      <div class="month-switch" aria-label="切换月份">
        <button type="button" class="ms-btn" id="home-month-prev" aria-label="上个月">‹</button>
        <span class="ms-label">${escapeHtml(monthLabel(m))}</span>
        <button type="button" class="ms-btn" id="home-month-next" aria-label="下个月">›</button>
      </div>
      ${S.desktop ? '<span class="readonly-tag">只读</span>' : ''}
    </div>
  </div>`;

  if (empty) {
    html += `<div class="card welcome-card" style="border-color:var(--accent)">
      <div class="section-title">欢迎使用简账</div>
      <div class="mt-8" style="font-size:14px;color:var(--text-2);line-height:1.7">
        ${S.desktop
          ? '电脑端是只读看板，请在安卓端记账并同步后拉取。'
          : '账本还是空的，可以导入旧账或直接记一笔。'}
      </div>
      <div class="row wrap mt-12">
        ${S.desktop ? '' : '<button type="button" class="btn primary" data-action="import-csv">导入 CSV 账本</button>'}
        ${S.desktop ? '' : '<button type="button" class="btn soft" data-action="go-record">记第一笔</button>'}
        <button type="button" class="btn ghost" data-action="goto-settings-sync">${S.desktop ? '去设置坚果云拉取' : '设置坚果云同步'}</button>
      </div>
      ${S.desktop ? '' : '<div class="tiny muted mt-12">“余额变更”会记为账户期初余额，不算收入。</div>'}
    </div>`;
  }

  html += `<div class="home-hero mt-12">
    <div class="hh-top">
      <div>
        <div class="hh-label">资产额</div>
        <div class="hh-value"${fxAmountAttr(total.net)}><span class="unit">¥</span>${fmtNumber(total.net)}</div>
      </div>
      <div class="hh-range">${monthRangeShort(m)}</div>
    </div>
    <div class="hh-meta">
      <span>总负债 <b>${fmtYuan(total.liabilities, { symbol: false })}</b></span>
      <span>${period}结余 <b class="${sum.net >= 0 ? 'income-text' : 'expense-text'}">${sum.net >= 0 ? '+' : ''}${fmtNumber(sum.net)}</b></span>
    </div>
  </div>`;

  html += `<div class="grid-2 mt-12">
    <div class="stat-card"><div class="stat-label">${period}支出</div><div class="stat-value expense-text"${fxAmountAttr(sum.expense)}>${fmtYuan(sum.expense)}</div></div>
    <div class="stat-card"><div class="stat-label">${period}收入</div><div class="stat-value income-text"${fxAmountAttr(sum.income)}>${fmtYuan(sum.income)}</div></div>
  </div>`;

  if (budget) {
    html += budgetRingHtml(budget, sum.expense, m);
  } else {
    html += `<div class="card mt-12" ${!S.desktop ? 'id="home-budget-card" role="button" tabindex="0" style="cursor:pointer"' : ''}>
      <div class="budget-head"><div class="section-title">${escapeHtml(monthLabel(m))}预算</div>${!S.desktop ? '<span class="btn-link">去设置</span>' : ''}</div>
      <div class="muted mt-8" style="font-size:13px">${S.desktop ? '在安卓端设置预算' : '还没有预算，点这里设置'}</div>
    </div>`;
  }

  const groups = new Map();
  for (const t of monthTxs) {
    const d = t.time.slice(0, 10);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(t);
  }
  html += `<div class="section-row"><div class="section-title">${period}流水</div>
    <div class="row">${m !== currentMonth() ? '<button type="button" class="btn-link" id="home-month-back">回到本月</button>' : ''}
    <button type="button" class="btn-link" data-action="view-all-tx">查看全部</button></div></div>`;
  if (monthTxs.length === 0) {
    html += `<div class="card empty"><div class="empty-title">这个月还没有流水</div><div class="empty-sub">${S.desktop ? '在安卓端记一笔后会同步到这里' : '点下面的加号，记下这个月的第一笔'}</div></div>`;
  } else {
    for (const [date, list] of groups) {
      let exp = 0, inc = 0, tra = 0;
      for (const t of list) {
        if (t.type === 'expense') exp += t.amount_cents;
        else if (t.type === 'income') inc += t.amount_cents;
        else if (t.type === 'transfer') tra += t.amount_cents;
      }
      const sums = [];
      if (exp) sums.push(`<span class="expense-text">支 <b>${fmtNumber(exp)}</b></span>`);
      if (inc) sums.push(`<span class="income-text">收 <b>${fmtNumber(inc)}</b></span>`);
      if (tra) sums.push(`<span class="transfer-text">转 <b>${fmtNumber(tra)}</b></span>`);
      html += `<div class="day-card card flush mt-12">
        <div class="day-head">
          <div class="day-name">${escapeHtml(homeDayLabel(date))}</div>
          <div class="day-sum">${sums.join('')}</div>
        </div>
        <div class="day-list">${list.map(homeTxRowHtml).join('')}</div>
      </div>`;
    }
  }
  return html;
}

function bindHomePage() {
  const prev = $('#home-month-prev');
  if (prev) prev.addEventListener('click', () => { S.homeMonth = shiftMonth(S.homeMonth || currentMonth(), -1); renderAll(false); });
  const next = $('#home-month-next');
  if (next) next.addEventListener('click', () => { S.homeMonth = shiftMonth(S.homeMonth || currentMonth(), 1); renderAll(false); });
  const back = $('#home-month-back');
  if (back) back.addEventListener('click', () => { S.homeMonth = currentMonth(); renderAll(false); });
  const ringBtn = $('#home-budget-ring');
  if (ringBtn) ringBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    S.budgetRingMode = S.budgetRingMode === 'percent' ? 'amount' : 'percent';
    try { localStorage.setItem('jiancai.budgetRingMode', S.budgetRingMode); } catch { /* 忽略 */ }
    renderAll(true);
  });
  if (!S.desktop) {
    const card = $('#home-budget-card');
    if (card) {
      const openForHomeMonth = () => openBudgetModal(S.homeMonth || currentMonth());
      card.addEventListener('click', openForHomeMonth);
      card.addEventListener('keydown', (e) => {
        if (e.target.closest('#home-budget-ring')) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openForHomeMonth(); }
      });
    }
  }
}

// ---------- 记账页（安卓） ----------

function ensureRecordDefaults() {
  const r = S.record;
  // 没有手动改过时间时，每次都跟随本机当前时间；手动选过时间或编辑旧流水时保持不动
  if (!r.time || r.timeAuto !== false) r.time = nowLocalDateTime();
  if (!Array.isArray(r.terms)) r.terms = [];
  const accounts = activeAccounts().filter((a) => !a.archived);
  if (!accounts.some((a) => a.id === r.accountId)) {
    let lastId = '';
    try { lastId = localStorage.getItem('jiancai.lastAccount') || ''; } catch { /* 忽略 */ }
    r.accountId = (accounts.find((a) => a.id === lastId) || accounts[0])?.id || null;
  }
  if (r.type === 'transfer') {
    if (!r.toAccountId || r.toAccountId === r.accountId || !accounts.some((a) => a.id === r.toAccountId)) {
      r.toAccountId = accounts.find((a) => a.id !== r.accountId)?.id || null;
    }
  } else {
    const cats = activeCategories(r.type).filter((c) => !c.archived);
    if (!cats.some((c) => c.id === r.categoryId)) r.categoryId = cats[0]?.id || null;
  }
}

function refreshAutoRecordTime() {
  if (S.tab !== 'record') return;
  const r = S.record;
  if (!r || r.editingId || r.timeAuto === false) return;
  const now = nowLocalDateTime();
  if (r.time === now) return;
  r.time = now;
  const span = $('#rec-time-btn span');
  if (span) span.textContent = formatTimeShort(now);
}

function startRecordClock() {
  if (S.recordClockTimer) return;
  S.recordClockTimer = setInterval(refreshAutoRecordTime, 10000);
}

function clockIcon() {
  return '<svg class="chip-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
}
function walletIcon() {
  return '<svg class="chip-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18"/><path d="M15.5 15h2.5"/></svg>';
}
function historyIcon() {
  return '<svg class="chip-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v4h4"/><path d="M12 8v4l2.5 1.5"/></svg>';
}

function recordTermCents(val) {
  const c = yuanToCents(val, false);
  return c === null ? 0 : c;
}

function recordTotalCents(rec = S.record) {
  let total = 0;
  let op = '+';
  for (const term of (rec.terms || [])) {
    const c = recordTermCents(term.val);
    total = op === '-' ? total - c : total + c;
    op = term.op === '-' ? '-' : '+';
  }
  const cur = yuanToCents(rec.amount, false);
  if (cur !== null) total = op === '-' ? total - cur : total + cur;
  return total;
}

function recordDisplayInfo(rec = S.record) {
  const terms = rec.terms || [];
  const total = recordTotalCents(rec);
  let big = rec.amount || '0';
  if (terms.length) big = fmtNumber(total);
  let expr = '';
  if (terms.length) {
    expr = terms.map((t) => `${t.val} ${t.op === '-' ? '−' : '+'}`).join(' ');
    if (rec.amount) expr += ` ${rec.amount}`;
  }
  return { big, expr, total };
}

function pressRecordKey(ch) {
  const r = S.record;
  let cur = r.amount || '';
  if (ch === '.') {
    if (cur.includes('.')) return;
    cur = cur ? `${cur}.` : '0.';
  } else {
    if (cur === '0') cur = ch;
    else cur += ch;
    const dot = cur.indexOf('.');
    if (dot >= 0) {
      if (cur.length - dot - 1 > 2) return;
    } else if (cur.replace(/^0+/, '').length > 9) {
      return;
    }
  }
  r.amount = cur;
}

function pressRecordOp(op) {
  const r = S.record;
  if (!r.amount) {
    if (r.terms.length) r.terms[r.terms.length - 1].op = op;
    return;
  }
  const cents = yuanToCents(r.amount, false);
  if (cents === null) return;
  r.terms.push({ val: r.amount, op });
  r.amount = '';
}

function backspaceRecord() {
  const r = S.record;
  if (r.amount) {
    r.amount = r.amount.slice(0, -1);
  } else if (r.terms.length) {
    const last = r.terms.pop();
    r.amount = last.val;
  }
}

function recordBudgetLineHtml() {
  if (S.record.type !== 'expense') return '';
  const ym = /^\d{4}-\d{2}/.test(S.record.time || '') ? S.record.time.slice(0, 7) : currentMonth();
  const budget = getBudget(ym);
  if (!budget) return '';
  const used = monthSummary(ym).expense;
  const left = budget.total_cents - used;
  return `<div class="rec-budget-line ${left < 0 ? 'over' : ''}">
    <span>${left >= 0 ? '剩余预算' : '已超预算'}</span>
    <b>${fmtYuan(Math.abs(left))}</b>
  </div>`;
}

function refreshRecordChrome() {
  const r = S.record;
  const disp = recordDisplayInfo(r);
  const amt = $('#rec-amount-display');
  if (amt) amt.textContent = disp.big;
  const expr = $('#rec-expr');
  if (expr) expr.textContent = disp.expr;
  const acc = accountById(r.accountId);
  const accBtn = $('#rec-account-btn');
  if (accBtn) accBtn.innerHTML = `${walletIcon()}<span>${escapeHtml(acc ? acc.name : '选择账户')}</span>`;
  const timeBtn = $('#rec-time-btn');
  if (timeBtn) timeBtn.innerHTML = `${clockIcon()}<span>${escapeHtml(formatTimeShort(r.time))}</span>`;
  const pendingOp = (r.terms && r.terms.length && !r.amount) ? r.terms[r.terms.length - 1].op : '';
  $$('[data-rec-key]', $('#view')).forEach((b) => {
    const k = b.dataset.recKey;
    if (k === '+' || k === '-') b.classList.toggle('active', pendingOp === k && !r.amount);
  });
}

function recordTransferCardHtml(role, label, acc, bal) {
  return `<button type="button" class="transfer-card" data-rec-pick="${role}">
    <span class="icon-badge" style="background:${safeColor(acc?.color)}">${escapeHtml(acc?.icon || '账')}</span>
    <span class="transfer-main"><small>${label}</small><b>${escapeHtml(acc ? acc.name : '请选择账户')}</b></span>
    <span class="transfer-bal">${acc && bal !== undefined ? `余额 ${fmtYuan(bal)}` : ''}</span>
    <span class="transfer-chev">›</span>
  </button>`;
}

function renderRecordPage() {
  ensureRecordDefaults();
  const r = S.record;
  const editing = !!r.editingId;
  const accounts = activeAccounts().filter((a) => !a.archived);
  if (accounts.length === 0) {
    return `<div class="record-page">
      <header class="rec-head">
        <button type="button" class="rec-back" id="rec-back" aria-label="返回首页">‹</button>
        <div class="rec-title">记一笔</div>
        <span class="rec-head-space"></span>
      </header>
      <div class="rec-empty card">
        <div class="empty-title">还没有可用账户</div>
        <div class="empty-sub">请先在“资产”页新建或启用一个账户</div>
        <button type="button" class="btn primary mt-12" data-action="go-assets">去资产页设置</button>
      </div>
    </div>`;
  }
  const cats = r.type === 'transfer' ? [] : activeCategories(r.type).filter((c) => !c.archived);
  const disp = recordDisplayInfo(r);
  const acc = accountById(r.accountId);
  const toAcc = accountById(r.toAccountId);
  const bal = accountBalances();
  const kbtn = (k, label, cls = '') =>
    `<button type="button" class="rec-key ${cls}" data-rec-key="${escapeHtml(k)}">${label}</button>`;

  const catsHtml = r.type === 'transfer'
    ? `<div class="rec-transfer">
        ${recordTransferCardHtml('from', '转出账户', acc, bal.get(r.accountId) || 0)}
        <button type="button" class="transfer-swap" id="rec-swap" aria-label="交换转出和转入账户"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v14"/><path d="m3.5 7.5 3.5-3.5 3.5 3.5"/><path d="M17 20V6"/><path d="m13.5 16.5 3.5 3.5 3.5-3.5"/></svg></button>
        ${recordTransferCardHtml('to', '转入账户', toAcc, bal.get(r.toAccountId) || 0)}
      </div>`
    : (cats.length === 0
      ? '<div class="empty"><div class="empty-sub">还没有可用分类，请到“资产”页新建或启用分类</div></div>'
      : `<div class="rec-cat-grid">${cats.map((c) =>
        `<button type="button" class="rec-cat ${c.id === r.categoryId ? 'active' : ''}" data-rec-cat="${escapeHtml(c.id)}">
          <span class="icon-badge" style="background:${safeColor(c.color)}">${escapeHtml(c.icon)}</span>
          <span class="name">${escapeHtml(c.name)}</span>
        </button>`).join('')}</div>`);

  const noteRow = `<div class="rec-note-row">
    <input id="rec-note" type="text" maxlength="100" placeholder="输入备注…" value="${escapeHtml(r.note)}" aria-label="备注">
    <button type="button" class="rec-note-history" id="rec-note-history" aria-label="历史备注">${historyIcon()}<span>历史</span></button>
  </div>`;

  const chips = `<div class="rec-chips">
    <button type="button" class="rec-chip" id="rec-time-btn">${clockIcon()}<span>${escapeHtml(formatTimeShort(r.time))}</span></button>
    ${r.type === 'transfer' ? '' : `<button type="button" class="rec-chip" id="rec-account-btn">${walletIcon()}<span>${escapeHtml(acc ? acc.name : '选择账户')}</span></button>`}
  </div>`;

  return `<div class="record-page">
    <header class="rec-head">
      <button type="button" class="rec-back" id="rec-back" aria-label="返回首页">‹</button>
      <div class="rec-title">${editing ? '修改流水' : '记一笔'}</div>
      <span class="rec-head-space">${editing ? '<span class="rec-edit-tag">修改中</span>' : ''}</span>
    </header>
    <div class="type-seg rec-seg">
      ${[['expense', '支出'], ['income', '收入'], ['transfer', '转账']].map(([v, label]) =>
        `<button type="button" class="seg-btn ${r.type === v ? 'active' : ''}" data-rec-type="${v}">${label}</button>`).join('')}
    </div>
    <div class="rec-scroll">${catsHtml}</div>
    <div class="rec-bottom">
      <div id="rec-budget-slot">${recordBudgetLineHtml()}</div>
      <div class="rec-amount-area">
        <div class="rec-amount-main"><span class="rec-cur">¥</span><span class="rec-amount" id="rec-amount-display">${escapeHtml(disp.big)}</span></div>
        <span class="rec-expr" id="rec-expr">${escapeHtml(disp.expr)}</span>
      </div>
      ${noteRow}
      ${chips}
      <div class="rec-keypad" id="rec-keypad">
        ${kbtn('1', '1')}${kbtn('2', '2')}${kbtn('3', '3')}${kbtn('back', '⌫', 'soft')}
        ${kbtn('4', '4')}${kbtn('5', '5')}${kbtn('6', '6')}${kbtn('+', '+', 'op')}
        ${kbtn('7', '7')}${kbtn('8', '8')}${kbtn('9', '9')}${kbtn('-', '−', 'op')}
        ${editing ? kbtn('delete', '删除', 'action danger') : kbtn('again', '再记', 'action again')}${kbtn('0', '0')}${kbtn('.', '.')}${kbtn('done', editing ? '保存修改' : '完成', 'action done')}
      </div>
    </div>
  </div>`;
}

function openNoteHistory() {
  ensureRecordDefaults();
  const r = S.record;
  const isTransfer = r.type === 'transfer';
  const cat = isTransfer ? null : categoryMap().get(r.categoryId);
  const scoped = isTransfer ? '转账' : (cat?.name ? `「${cat.name}」` : '当前分类');
  const cutoff = nowLocalDateTime(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
  const map = new Map();
  for (const t of txSortedDesc()) {
    if (!t.time || t.time < cutoff) continue;
    // 历史备注按当前类型/分类分别统计：支出/收入只看本分类，转账只看转账记录
    if (isTransfer) {
      if (t.type !== 'transfer') continue;
    } else {
      if (t.type !== r.type) continue;
      if (!r.categoryId || t.category_id !== r.categoryId) continue;
    }
    const n = (t.note || '').trim();
    if (!n) continue;
    const item = map.get(n) || { note: n, count: 0, last: t.time };
    item.count += 1;
    map.set(n, item);
  }
  const items = Array.from(map.values()).sort((a, b) => (b.count - a.count) || (a.last < b.last ? 1 : -1)).slice(0, 60);
  const hint = `<div class="tiny muted" style="margin-bottom:8px">只统计近 30 天${escapeHtml(scoped)}用过的备注，按使用次数排序</div>`;
  const body = hint + (items.length
    ? `<div class="history-list">${items.map((x) =>
      `<button type="button" class="history-item" data-note="${escapeHtml(x.note)}"><span>${escapeHtml(x.note)}</span><b>${x.count}</b></button>`).join('')}</div>`
    : `<div class="empty"><div class="empty-title">近 30 天${escapeHtml(scoped)}还没有备注</div><div class="empty-sub">记几笔并填备注后，这里会按分类自动汇总。</div></div>`);
  const modal = openModal(modalShell('历史备注', body));
  modal.classList.add('sheet-modal');
  $$('[data-note]', modal).forEach((b) => b.addEventListener('click', () => {
    S.record.note = b.dataset.note;
    const inp = $('#rec-note');
    if (inp) inp.value = S.record.note;
    closeModal();
  }));
}

function openAccountPicker(target) {
  const accounts = activeAccounts().filter((a) => !a.archived);
  const bal = accountBalances();
  const currentId = target === 'to' ? S.record.toAccountId : S.record.accountId;
  const body = `<div class="picker-list">${accounts.map((a) => {
    const active = a.id === currentId;
    return `<button type="button" class="picker-item ${active ? 'active' : ''}" data-pick-account="${escapeHtml(a.id)}">
      <span class="icon-badge sm" style="background:${safeColor(a.color)}">${escapeHtml(a.icon)}</span>
      <span class="picker-main"><b>${escapeHtml(a.name)}</b><small>${escapeHtml(accountKindLabel(a.kind))} · 余额 ${fmtYuan(bal.get(a.id) || 0)}</small></span>
      <span class="picker-check">${active ? '✓' : ''}</span>
    </button>`;
  }).join('')}</div>`;
  const modal = openModal(modalShell(target === 'to' ? '选择转入账户' : '选择账户', body));
  modal.classList.add('sheet-modal');
  $$('[data-pick-account]', modal).forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.pickAccount;
    if (target === 'to' && id === S.record.accountId) { toast('转出和转入不能是同一个账户', 'error'); return; }
    if (target !== 'to' && S.record.type === 'transfer' && id === S.record.toAccountId) { toast('转出和转入不能是同一个账户', 'error'); return; }
    if (target === 'to') S.record.toAccountId = id;
    else S.record.accountId = id;
    closeModal();
    if (S.record.type === 'transfer') renderAll(true);
    else refreshRecordChrome();
  }));
}

function openTimePicker() {
  const r = S.record;
  const fallback = nowLocalDateTime();
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/.exec(r.time || '');
  const st = {
    hour: m ? Number(m[2]) : Number(fallback.slice(11, 13)),
    minute: m ? Number(m[3]) : Number(fallback.slice(14, 16)),
    date: m ? m[1] : fallback.slice(0, 10),
    mode: 'hour',
    style: 'dial',
  };
  if (!Number.isFinite(st.hour) || st.hour < 0 || st.hour > 23) st.hour = 13;
  if (!Number.isFinite(st.minute) || st.minute < 0 || st.minute > 59) st.minute = 36;

  const modal = openModal(`<div class="tp-clock" id="tp-clock">
    <div class="tp-display" aria-live="polite">
      <button type="button" class="tp-part" id="tp-hour-part">13</button>
      <span class="tp-colon">:</span>
      <button type="button" class="tp-part" id="tp-min-part">36</button>
    </div>
    <div class="tp-dial-wrap" id="tp-dial-wrap"><div class="tp-dial" id="tp-dial"></div></div>
    <div class="tp-fine hidden" id="tp-fine">
      <button type="button" class="tp-step" id="tp-min-minus" aria-label="分钟减一">−1 分</button>
      <span class="tp-fine-hint">点击或拖动表盘选任意分钟</span>
      <button type="button" class="tp-step" id="tp-min-plus" aria-label="分钟加一">+1 分</button>
    </div>
    <div class="tp-input-wrap hidden" id="tp-input-wrap">
      <label><span>小时</span><input id="tp-hour-input" type="number" inputmode="numeric" min="0" max="23"></label>
      <span class="tp-input-colon">:</span>
      <label><span>分钟</span><input id="tp-minute-input" type="number" inputmode="numeric" min="0" max="59"></label>
    </div>
    <div class="tp-bottom">
      <div class="tp-row">
        <button type="button" class="tp-link" id="tp-style-btn">切换样式</button>
        <input type="date" class="tp-date" id="tp-date-input" aria-label="日期">
      </div>
      <div class="tp-actions">
        <button type="button" class="tp-link" id="tp-cancel">取消</button>
        <button type="button" class="tp-link strong" id="tp-done">完成</button>
      </div>
    </div>
  </div>`);
  modal.classList.add('time-modal');
  if (modal.parentElement) modal.parentElement.classList.add('time-backdrop');

  const hourPart = $('#tp-hour-part', modal);
  const minPart = $('#tp-min-part', modal);
  const dialWrap = $('#tp-dial-wrap', modal);
  const dial = $('#tp-dial', modal);
  const inputWrap = $('#tp-input-wrap', modal);
  const hourInput = $('#tp-hour-input', modal);
  const minuteInput = $('#tp-minute-input', modal);
  const dateInput = $('#tp-date-input', modal);
  dateInput.value = st.date;

  let minutePointerActive = false;

  function dialHtml() {
    let nums = '';
    let ticks = '';
    let angle = 0;
    let rf = 0.37;
    if (st.mode === 'hour') {
      for (let h = 1; h <= 12; h++) {
        nums += `<button type="button" class="tp-num outer ${st.hour === h ? 'active' : ''}" data-tp-hour="${h}" style="--a:${(h % 12) * 30}deg">${h}</button>`;
      }
      for (const h of [0, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]) {
        nums += `<button type="button" class="tp-num inner ${st.hour === h ? 'active' : ''}" data-tp-hour="${h}" style="--a:${(h % 12) * 30}deg">${h === 0 ? '00' : h}</button>`;
      }
      angle = (st.hour % 12) * 30;
      rf = (st.hour === 0 || st.hour >= 13) ? 0.21 : 0.37;
    } else {
      // 60 个分钟刻度：浅色小刻度=普通分钟，加粗刻度=5 分钟节点；可点按/拖动表盘任意位置精确选分钟
      for (let i = 0; i < 60; i++) {
        ticks += `<i class="tp-tick${i % 5 === 0 ? ' major' : ''}" style="--a:${i * 6}deg"></i>`;
      }
      for (let i = 0; i < 12; i++) {
        const mm = i * 5;
        nums += `<button type="button" class="tp-num minute ${st.minute === mm ? 'active' : ''}" data-tp-minute="${mm}" style="--a:${i * 30}deg">${pad2(mm)}</button>`;
      }
      angle = st.minute * 6;
      rf = 0.37;
    }
    return `<div class="tp-ticks" aria-hidden="true">${ticks}</div><div class="tp-hand" style="--hand-a:${angle}deg;--hand-h:calc(var(--dial) * ${rf} - 18px)"></div>
      <div class="tp-center-dot"></div>${nums}`;
  }

  function updateMinuteVisual() {
    minPart.textContent = pad2(st.minute);
    minuteInput.value = pad2(st.minute);
    const hand = dial.querySelector('.tp-hand');
    if (hand) hand.style.setProperty('--hand-a', (st.minute * 6) + 'deg');
    $$('.tp-num.minute', dial).forEach((b) => b.classList.toggle('active', Number(b.dataset.tpMinute) === st.minute));
  }

  function minuteFromPointer(e) {
    const rect = dial.getBoundingClientRect();
    const dx = e.clientX - (rect.left + rect.width / 2);
    const dy = e.clientY - (rect.top + rect.height / 2);
    let deg = Math.atan2(dx, -dy) * 180 / Math.PI;
    if (deg < 0) deg += 360;
    return Math.round(deg / 6) % 60;
  }

  function stepMinute(delta) {
    st.minute = (st.minute + delta + 60) % 60;
    updateMinuteVisual();
  }

  function renderClock() {
    if (st.mode !== 'minute') minutePointerActive = false;
    hourPart.textContent = pad2(st.hour);
    minPart.textContent = pad2(st.minute);
    hourPart.classList.toggle('active', st.mode === 'hour');
    minPart.classList.toggle('active', st.mode === 'minute');
    dialWrap.classList.toggle('hidden', st.style !== 'dial');
    inputWrap.classList.toggle('hidden', st.style !== 'input');
    const fineRow = $('#tp-fine', modal);
    if (fineRow) fineRow.classList.toggle('hidden', !(st.style === 'dial' && st.mode === 'minute'));
    hourInput.value = String(st.hour);
    minuteInput.value = pad2(st.minute);
    if (st.style === 'dial') {
      dial.innerHTML = dialHtml();
      $$('[data-tp-hour]', dial).forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        st.hour = Number(b.dataset.tpHour);
        st.mode = 'minute';
        renderClock();
      }));
      $$('[data-tp-minute]', dial).forEach((b) => b.addEventListener('click', (e) => {
        e.stopPropagation();
        // 指针点击统一由表盘 pointerdown 按落点角度精确选择；这里只保留键盘触发的点击
        if (e.detail > 0) return;
        st.minute = Number(b.dataset.tpMinute);
        renderClock();
      }));
      dial.onpointerdown = (e) => {
        if (st.mode !== 'minute') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        minutePointerActive = true;
        try { dial.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        st.minute = minuteFromPointer(e);
        updateMinuteVisual();
        e.preventDefault();
      };
      dial.onpointermove = (e) => {
        if (!minutePointerActive) return;
        st.minute = minuteFromPointer(e);
        updateMinuteVisual();
        e.preventDefault();
      };
      const endMinuteDrag = (e) => {
        if (!minutePointerActive) return;
        minutePointerActive = false;
        try { dial.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      };
      dial.onpointerup = endMinuteDrag;
      dial.onpointercancel = endMinuteDrag;
    }
  }

  hourPart.addEventListener('click', () => { st.mode = 'hour'; renderClock(); });
  minPart.addEventListener('click', () => { st.mode = 'minute'; renderClock(); });
  const minMinus = $('#tp-min-minus', modal);
  const minPlus = $('#tp-min-plus', modal);
  if (minMinus) minMinus.addEventListener('click', () => stepMinute(-1));
  if (minPlus) minPlus.addEventListener('click', () => stepMinute(1));
  const styleBtn = $('#tp-style-btn', modal);
  styleBtn.addEventListener('click', () => { st.style = st.style === 'dial' ? 'input' : 'dial'; renderClock(); });
  hourInput.addEventListener('change', () => {
    const n = Math.max(0, Math.min(23, Math.round(Number(hourInput.value) || 0)));
    st.hour = n; renderClock();
  });
  minuteInput.addEventListener('change', () => {
    const n = Math.max(0, Math.min(59, Math.round(Number(minuteInput.value) || 0)));
    st.minute = n; renderClock();
  });
  dateInput.addEventListener('change', () => { if (dateInput.value) st.date = dateInput.value; });
  $('#tp-cancel', modal).addEventListener('click', closeModal);
  $('#tp-done', modal).addEventListener('click', () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(st.date)) { toast('请选择正确日期', 'error'); return; }
    S.record.time = `${st.date} ${pad2(st.hour)}:${pad2(st.minute)}`;
    S.record.timeAuto = false;
    closeModal();
    renderAll(true);
  });
  renderClock();
}

function bindRecordPage() {
  const back = $('#rec-back');
  if (back) back.addEventListener('click', async () => {
    if (S.record.editingId) {
      const ok = await confirmDialog('放弃修改？', '当前修改还没保存，返回后不会保留。', { confirmText: '放弃', danger: true });
      if (!ok) return;
      S.record = newRecordState();
    }
    S.tab = 'home';
    renderAll(false);
  });

  const keypad = $('#rec-keypad');
  if (!keypad) return;

  $$('[data-rec-type]').forEach((b) => b.addEventListener('click', () => {
    const noteEl = $('#rec-note');
    if (noteEl) S.record.note = noteEl.value;
    S.record.type = b.dataset.recType;
    ensureRecordDefaults();
    renderAll(true);
  }));

  $$('[data-rec-cat]').forEach((b) => b.addEventListener('click', () => {
    S.record.categoryId = b.dataset.recCat;
    $$('[data-rec-cat]').forEach((x) => x.classList.toggle('active', x === b));
  }));

  $$('[data-rec-pick]').forEach((b) => b.addEventListener('click', () => openAccountPicker(b.dataset.recPick)));
  const swap = $('#rec-swap');
  if (swap) swap.addEventListener('click', () => {
    if (!S.record.toAccountId) return;
    const a = S.record.accountId;
    S.record.accountId = S.record.toAccountId;
    S.record.toAccountId = a;
    renderAll(true);
  });

  const noteInput = $('#rec-note');
  if (noteInput) noteInput.addEventListener('input', () => { S.record.note = noteInput.value; });
  const historyBtn = $('#rec-note-history');
  if (historyBtn) historyBtn.addEventListener('click', openNoteHistory);
  const timeBtn = $('#rec-time-btn');
  if (timeBtn) timeBtn.addEventListener('click', openTimePicker);
  const accBtn = $('#rec-account-btn');
  if (accBtn) accBtn.addEventListener('click', () => openAccountPicker('from'));

  keypad.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rec-key]');
    if (!btn) return;
    const k = btn.dataset.recKey;
    if (/^\d$/.test(k)) { pressRecordKey(k); refreshRecordChrome(); }
    else if (k === '.') { pressRecordKey('.'); refreshRecordChrome(); }
    else if (k === 'back') { backspaceRecord(); refreshRecordChrome(); }
    else if (k === '+' || k === '-') { pressRecordOp(k); refreshRecordChrome(); }
    else if (k === 'again' || k === 'done') saveRecord(k);
    else if (k === 'delete') deleteEditingRecord();
  });
}

async function saveRecord(mode) {
  const noteEl = $('#rec-note');
  if (noteEl) S.record.note = noteEl.value;
  const r = S.record;
  ensureRecordDefaults();
  const cents = recordTotalCents(r);
  if (cents <= 0) { toast('金额合计需要大于 0', 'error'); return; }
  if (!r.accountId) { toast('请选择账户', 'error'); return; }
  if (r.type === 'transfer') {
    if (!r.toAccountId) { toast('请选择转入账户', 'error'); return; }
    if (r.toAccountId === r.accountId) { toast('转出和转入不能是同一个账户', 'error'); return; }
  } else if (!r.categoryId) { toast('请选择分类', 'error'); return; }
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(r.time)) { toast('请选择正确的时间', 'error'); return; }
  const payload = {
    time: r.time, type: r.type, amount_cents: cents,
    category_id: r.type === 'transfer' ? null : r.categoryId,
    account_id: r.accountId,
    to_account_id: r.type === 'transfer' ? r.toAccountId : null,
    note: (r.note || '').trim(), tags: [],
  };
  const keys = $$('#rec-keypad [data-rec-key]');
  keys.forEach((b) => { b.disabled = true; });
  try {
    const snap = r.editingId
      ? await invoke('tx_update', { id: r.editingId, input: payload })
      : await invoke('tx_add', { input: payload });
    const wasEditing = !!r.editingId;
    S.snapshot = snap;
    try { localStorage.setItem('jiancai.lastAccount', r.accountId); } catch { /* 忽略 */ }
    if (wasEditing) {
      S.record = newRecordState();
      toast('已保存修改');
      S.tab = 'home';
      renderAll(false);
    } else if (mode === 'again') {
      S.record = {
        ...newRecordState(), type: r.type, categoryId: r.categoryId, accountId: r.accountId,
        toAccountId: r.toAccountId,
      };
      toast('已记一笔，继续记下一笔');
      renderAll(true);
    } else {
      S.record = newRecordState();
      toast('已记一笔');
      S.tab = 'home';
      renderAll(false);
    }
  } catch (e) {
    toast('保存失败：' + (e?.message || e), 'error');
    keys.forEach((b) => { b.disabled = false; });
  }
}

async function deleteEditingRecord() {
  const id = S.record.editingId;
  if (!id) return;
  const ok = await confirmDialog('删除这笔流水？', '删除后这笔记录不再计入统计和余额。', { confirmText: '删除', danger: true });
  if (!ok) return;
  try {
    const snap = await invoke('tx_delete', { id });
    S.snapshot = snap;
    S.record = newRecordState();
    toast('已删除');
    S.tab = 'home';
    renderAll(false);
  } catch (e) { toast('删除失败：' + (e?.message || e), 'error'); }
}

// ---------- 流水列表（桌面页 + 安卓弹窗） ----------

function ledgerFilteredTxs() {
  const f = S.ledger;
  const q = f.q.trim().toLowerCase();
  const cmap = categoryMap();
  const amap = accountMap();
  return txSortedDesc().filter((t) => {
    if (f.type !== 'all' && t.type !== f.type) return false;
    if (f.month && !t.time.startsWith(f.month + '-')) return false;
    if (!q) return true;
    const c = t.category_id ? cmap.get(t.category_id) : null;
    const a = amap.get(t.account_id);
    const to = t.to_account_id ? amap.get(t.to_account_id) : null;
    const hay = [
      t.note, typeLabel(t.type), c?.name, a?.name, to?.name,
      fmtNumber(t.amount_cents), String(t.amount_cents), t.time,
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function ledgerMonths() {
  const set = new Set();
  for (const t of activeTxs()) set.add(t.time.slice(0, 7));
  return Array.from(set).sort().reverse();
}

function ledgerFilterBarHtml(prefix) {
  const f = S.ledger;
  const months = ledgerMonths();
  return `<div class="filter-bar">
    <input class="input" id="${prefix}-q" type="search" placeholder="搜备注、分类、账户、金额…" value="${escapeHtml(f.q)}">
    <select class="input" id="${prefix}-type">
      <option value="all" ${f.type === 'all' ? 'selected' : ''}>全部类型</option>
      <option value="expense" ${f.type === 'expense' ? 'selected' : ''}>支出</option>
      <option value="income" ${f.type === 'income' ? 'selected' : ''}>收入</option>
      <option value="transfer" ${f.type === 'transfer' ? 'selected' : ''}>转账</option>
    </select>
    <select class="input" id="${prefix}-month">
      <option value="" ${!f.month ? 'selected' : ''}>全部月份</option>
      ${months.map((m) => `<option value="${m}" ${f.month === m ? 'selected' : ''}>${escapeHtml(monthLabel(m))}</option>`).join('')}
    </select>
  </div>`;
}

function ledgerListHtml() {
  const txs = ledgerFilteredTxs();
  let exp = 0, inc = 0;
  for (const t of txs) { if (t.type === 'expense') exp += t.amount_cents; else if (t.type === 'income') inc += t.amount_cents; }
  let html = `<div class="filter-summary"><span>共 ${txs.length} 笔</span><span>支出 ${fmtYuan(exp)}</span><span>收入 ${fmtYuan(inc)}</span></div>`;
  if (txs.length === 0) {
    html += `<div class="empty"><div class="empty-title">没有符合条件的流水</div><div class="empty-sub">换个关键词或筛选条件试试</div></div>`;
    return html;
  }
  const groups = new Map();
  for (const t of txs) {
    const d = t.time.slice(0, 10);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(t);
  }
  html += `<div class="card flush"><div class="tx-list">`;
  for (const [date, list] of groups) {
    let dExp = 0, dInc = 0;
    for (const t of list) { if (t.type === 'expense') dExp += t.amount_cents; else if (t.type === 'income') dInc += t.amount_cents; }
    const parts = [];
    if (dExp) parts.push(`支 ${fmtNumber(dExp)}`);
    if (dInc) parts.push(`收 ${fmtNumber(dInc)}`);
    html += `<div class="date-group-head"><span>${escapeHtml(date)} ${escapeHtml(weekdayCn(date))}</span><span>${escapeHtml(parts.join(' · '))}</span></div>`;
    html += list.map((t) => txRowHtml(t, { withTime: false })).join('');
  }
  html += `</div></div>`;
  return html;
}

function bindLedgerFilters(root, listEl, prefix) {
  const apply = () => {
    S.ledger.q = $(`#${prefix}-q`, root)?.value || '';
    S.ledger.type = $(`#${prefix}-type`, root)?.value || 'all';
    S.ledger.month = $(`#${prefix}-month`, root)?.value || '';
    listEl.innerHTML = ledgerListHtml();
    bindTxClicks(listEl);
  };
  $(`#${prefix}-q`, root)?.addEventListener('input', apply);
  $(`#${prefix}-type`, root)?.addEventListener('change', apply);
  $(`#${prefix}-month`, root)?.addEventListener('change', apply);
}

function bindTxClicks(root) {
  $$('[data-tx-id]', root).forEach((el) => el.addEventListener('click', () => openTxDetail(el.dataset.txId)));
}

function renderLedgerPage() {
  return `<div class="page-head">
    <div><div class="page-title">流水</div><div class="page-sub">全部账本记录 · 只读查询</div></div>
    <span class="readonly-tag">只读</span>
  </div>
  ${ledgerFilterBarHtml('ledger')}
  <div id="ledger-list">${ledgerListHtml()}</div>`;
}

function bindLedgerPage() {
  const list = $('#ledger-list');
  if (!list) return;
  bindLedgerFilters($('#view'), list, 'ledger');
}

function openLedgerModal() {
  const modal = openModal(modalShell('全部流水', ledgerFilterBarHtml('ledger-modal') + '<div id="ledger-modal-list" class="mt-12">' + ledgerListHtml() + '</div>', '', { size: 'wide' }));
  const list = $('#ledger-modal-list', modal);
  bindLedgerFilters(modal, list, 'ledger-modal');
  bindTxClicks(list);
}

// ---------- 统计页 ----------

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function renderStatsPage() {
  const m = S.stats.month;
  const sum = monthSummary(m);
  const kind = S.stats.kind;
  const txs = activeTxs().filter((t) => t.time.startsWith(m + '-') && t.type === kind);
  const expMonth = activeTxs().filter((t) => t.time.startsWith(m + '-') && t.type === 'expense');
  const expRows6 = [5, 4, 3, 2, 1, 0].map((back) => {
    const ym = shiftMonth(m, -back);
    const s = monthSummary(ym);
    return { ym, label: `${Number(ym.slice(5, 7))}月`, ...s };
  });
  const has6m = expRows6.some((r) => r.expense > 0 || r.income > 0);
  const top5 = expMonth.slice().sort((a, b) => b.amount_cents - a.amount_cents || (a.time < b.time ? 1 : -1)).slice(0, 5);
  return `<div class="page-head">
    <div><div class="page-title">统计</div><div class="page-sub">按月查看收支、分类占比与大额支出</div></div>
    <div class="month-switch">
      <button type="button" class="btn icon-only" id="stats-prev" aria-label="上个月">‹</button>
      <div class="month-title">${escapeHtml(monthLabel(m))}</div>
      <button type="button" class="btn icon-only" id="stats-next" aria-label="下个月">›</button>
    </div>
  </div>
  ${m !== currentMonth() ? '<div class="row mt-8" style="margin-top:-6px"><button type="button" class="btn-link" id="stats-current">回到本月</button></div>' : ''}
  <div class="grid-3 mt-12">
    <div class="stat-card"><div class="stat-label">支出</div><div class="stat-value expense-text">${fmtNumber(sum.expense)}</div></div>
    <div class="stat-card"><div class="stat-label">收入</div><div class="stat-value income-text">${fmtNumber(sum.income)}</div></div>
    <div class="stat-card"><div class="stat-label">结余</div><div class="stat-value ${sum.net >= 0 ? 'income-text' : 'expense-text'}">${sum.net >= 0 ? '+' : ''}${fmtNumber(sum.net)}</div></div>
  </div>
  <div class="type-seg seg-2 mt-12">
    <button type="button" class="seg-btn kind-expense ${kind === 'expense' ? 'active' : ''}" data-stats-kind="expense">支出分析</button>
    <button type="button" class="seg-btn kind-income ${kind === 'income' ? 'active' : ''}" data-stats-kind="income">收入分析</button>
  </div>
  <div class="card chart-card mt-12">
    <div class="card-head">
      <div class="section-title">每日${kind === 'expense' ? '支出' : '收入'}趋势</div>
      <div class="row">
        <span class="tiny muted">${txs.length} 笔</span>
        ${txs.length ? `<button type="button" class="line-style-btn" id="stats-line-style">折线：${S.stats.lineStyle === 'smooth' ? '平滑' : '直线'}</button>` : ''}
      </div>
    </div>
    ${txs.length === 0 ? '<div class="empty"><div class="empty-title">这个月还没有' + (kind === 'expense' ? '支出' : '收入') + '</div></div>' : '<div id="chart-trend" class="chart-box"></div>'}
  </div>
  <div class="card chart-card mt-12">
    <div class="card-head">
      <div class="section-title">近 6 个月收支趋势</div>
      <span class="tiny muted">${escapeHtml(expRows6[0].label)}—${escapeHtml(expRows6[5].label)}</span>
    </div>
    ${has6m ? '<div id="chart-6m" class="chart-box chart-box-lg"></div>' : '<div class="empty"><div class="empty-title">这 6 个月还没有账目</div></div>'}
  </div>
  <div class="card mt-12">
    <div class="card-head"><div class="section-title">${kind === 'expense' ? '支出' : '收入'}分类占比</div></div>
    <div id="stats-breakdown"></div>
  </div>
  <div class="card chart-card mt-12">
    <div class="card-head">
      <div class="section-title">大额支出前 5 名</div>
      <span class="tiny muted">${escapeHtml(monthLabel(m))}</span>
    </div>
    ${top5.length === 0
      ? '<div class="empty"><div class="empty-title">这个月还没有支出</div></div>'
      : `<div id="chart-top5" class="chart-box chart-box-top5"></div>
        <div class="tiny muted mt-8" style="padding:0 2px 6px">按单笔支出从高到低排列。</div>`}
  </div>`;
}

function openLineStyleModal() {
  const cur = S.stats.lineStyle;
  const rows = [
    ['smooth', '平滑', '线条圆滑，看起来更柔和'],
    ['straight', '直线', '折点之间直接连直线，更直观'],
  ];
  const body = `<div class="radio-list">${rows.map(([val, label, sub]) =>
    `<button type="button" class="radio-row ${cur === val ? 'active' : ''}" data-line-style="${val}">
      <span class="radio-dot"></span>
      <span class="radio-main"><b>${label}</b><small>${sub}</small></span>
    </button>`).join('')}</div>`;
  const modal = openModal(modalShell('折线图样式', body));
  modal.classList.add('sheet-modal');
  $$('[data-line-style]', modal).forEach((b) => b.addEventListener('click', () => {
    S.stats.lineStyle = b.dataset.lineStyle;
    try { localStorage.setItem('jiancai.statsLineStyle', S.stats.lineStyle); } catch { /* 忽略 */ }
    closeModal();
    renderAll(true);
  }));
}

function bindStatsPage() {
  $('#stats-prev')?.addEventListener('click', () => { S.stats.month = shiftMonth(S.stats.month, -1); renderAll(true); });
  $('#stats-next')?.addEventListener('click', () => { S.stats.month = shiftMonth(S.stats.month, 1); renderAll(true); });
  $('#stats-current')?.addEventListener('click', () => { S.stats.month = currentMonth(); renderAll(true); });
  $$('[data-stats-kind]').forEach((b) => b.addEventListener('click', () => { S.stats.kind = b.dataset.statsKind; renderAll(true); }));
  $('#stats-line-style')?.addEventListener('click', openLineStyleModal);
  renderStatsCharts();
}

function renderStatsCharts() {
  const m = S.stats.month;
  const kind = S.stats.kind;
  const txs = activeTxs().filter((t) => t.time.startsWith(m + '-') && t.type === kind);
  const cmap = categoryMap();

  // 分类汇总
  const byCat = new Map();
  for (const t of txs) {
    const key = t.category_id || '__none__';
    if (!byCat.has(key)) byCat.set(key, { id: key, cents: 0, count: 0 });
    const item = byCat.get(key);
    item.cents += t.amount_cents;
    item.count += 1;
  }
  const rows = Array.from(byCat.values()).sort((a, b) => b.cents - a.cents).map((x) => {
    const c = x.id !== '__none__' ? cmap.get(x.id) : null;
    return { ...x, name: c?.name || '未分类', icon: c?.icon || '类', color: safeColor(c?.color, '#2f699e') };
  });
  const total = rows.reduce((s, x) => s + x.cents, 0);

  const breakdownEl = $('#stats-breakdown');
  if (breakdownEl) {
    if (rows.length === 0) {
      breakdownEl.innerHTML = '<div class="empty"><div class="empty-title">暂无分类数据</div></div>';
    } else {
      const max = rows[0].cents || 1;
      breakdownEl.innerHTML = `<div id="chart-pie" class="chart-box"></div>
        <div class="mt-8">${rows.map((r) => `
          <div class="rank-row">
            <span class="icon-badge sm" style="background:${r.color}">${escapeHtml(r.icon)}</span>
            <div class="rank-main">
              <div class="rank-top"><span>${escapeHtml(r.name)}</span><span class="rank-amt">${fmtYuan(r.cents)}</span></div>
              <div class="rank-bar"><div class="rank-fill" style="width:${(r.cents / max * 100).toFixed(1)}%;background:${r.color}"></div></div>
            </div>
            <span class="rank-pct">${total > 0 ? Math.round(r.cents / total * 100) : 0}%</span>
          </div>`).join('')}</div>`;
    }
  }

  requestAnimationFrame(() => {
    const chartLib = window.echarts;
    if (!chartLib) return;
    const textColor = cssVar('--text-2') || '#666';
    const muted = cssVar('--muted') || '#999';
    const grid = cssVar('--chart-grid') || '#eee';
    const surface = cssVar('--surface') || '#fff';
    const accent = kind === 'expense' ? (cssVar('--expense') || '#e5484d') : (cssVar('--income') || '#18a058');
    const incomeCol = cssVar('--income') || '#18a058';
    const expenseCol = cssVar('--expense') || '#e5484d';

    const trendEl = $('#chart-trend');
    if (trendEl && txs.length > 0) {
      const dimAll = daysInMonth(m);
      const cur = currentMonth();
      const nDays = m === cur ? Math.min(dimAll, new Date().getDate()) : dimAll;
      const dayData = Array.from({ length: nDays }, () => 0);
      for (const t of txs) {
        const d = Number(t.time.slice(8, 10));
        if (d >= 1 && d <= nDays) dayData[d - 1] += t.amount_cents;
      }
      const totalCents = dayData.reduce((s, v) => s + v, 0);
      const avgCents = nDays > 0 ? totalCents / nDays : 0;
      const chart = chartLib.init(trendEl);
      chart.setOption({
        animationDuration: 350,
        grid: { left: 8, right: 12, top: 22, bottom: 4, containLabel: true },
        tooltip: {
          trigger: 'axis',
          backgroundColor: surface,
          borderColor: grid,
          textStyle: { color: cssVar('--text') || '#222', fontSize: 12 },
          formatter: (params) => {
            const p = params[0];
            return `${m}-${String(p.dataIndex + 1).padStart(2, '0')}<br/>${kind === 'expense' ? '支出' : '收入'}：¥${fmtNumber(p.value)}`;
          },
        },
        xAxis: {
          type: 'category',
          boundaryGap: false,
          data: Array.from({ length: nDays }, (_, i) => String(i + 1)),
          axisLine: { lineStyle: { color: grid } },
          axisTick: { show: false },
          axisLabel: { color: muted, fontSize: 10, interval: nDays > 20 ? 3 : 1 },
        },
        yAxis: {
          type: 'value',
          splitLine: { lineStyle: { color: grid, type: 'dashed' } },
          axisLabel: {
            color: muted, fontSize: 10,
            formatter: (v) => v >= 10000 ? (v / 100).toFixed(0) + '元' : (v / 100).toFixed(0),
          },
        },
        series: [{
          type: 'line',
          data: dayData,
          smooth: S.stats.lineStyle === 'smooth',
          symbol: 'circle',
          symbolSize: 6,
          showSymbol: true,
          lineStyle: { color: accent, width: 2.6 },
          itemStyle: { color: surface, borderColor: accent, borderWidth: 2 },
          areaStyle: { color: accent, opacity: 0.08 },
          emphasis: { focus: 'series', itemStyle: { color: accent, borderColor: accent } },
          markLine: {
            silent: true,
            symbol: 'none',
            precision: 2,
            lineStyle: { color: accent, type: 'dashed', width: 1.3, opacity: 0.75 },
            label: {
              show: true,
              position: 'insideEndTop',
              color: textColor,
              fontSize: 10,
              formatter: `日均 ¥${fmtNumber(avgCents)}`,
            },
            data: [{ yAxis: avgCents }],
          },
        }],
      });
      S.charts.push(chart);
    }

    const sixEl = $('#chart-6m');
    if (sixEl) {
      const months6 = [5, 4, 3, 2, 1, 0].map((back) => {
        const ym = shiftMonth(m, -back);
        return { ym, label: `${Number(ym.slice(5, 7))}月`, ...monthSummary(ym) };
      });
      const chart = chartLib.init(sixEl);
      chart.setOption({
        animationDuration: 350,
        legend: {
          top: 0, left: 0, itemWidth: 10, itemHeight: 8, itemGap: 12,
          textStyle: { color: textColor, fontSize: 11 },
          data: ['收入', '支出', '结余'],
        },
        grid: { left: 8, right: 8, top: 30, bottom: 4, containLabel: true },
        tooltip: {
          trigger: 'axis',
          backgroundColor: surface,
          borderColor: grid,
          textStyle: { color: cssVar('--text') || '#222', fontSize: 12 },
          formatter: (params) => {
            const idx = params[0]?.dataIndex ?? 0;
            const r = months6[idx];
            const fmtS = (v) => `${v > 0 ? '+' : ''}¥${fmtNumber(v)}`;
            return `${r.ym}<br/>收入：¥${fmtNumber(r.income)}<br/>支出：¥${fmtNumber(r.expense)}<br/>结余：${fmtS(r.net)}`;
          },
        },
        xAxis: {
          type: 'category',
          data: months6.map((r) => r.label),
          axisLine: { lineStyle: { color: grid } },
          axisTick: { show: false },
          axisLabel: { color: muted, fontSize: 10 },
        },
        yAxis: {
          type: 'value',
          splitLine: { lineStyle: { color: grid, type: 'dashed' } },
          axisLabel: { color: muted, fontSize: 10, formatter: (v) => v >= 10000 ? (v / 100).toFixed(0) + '元' : (v / 100).toFixed(0) },
        },
        series: [
          { name: '收入', type: 'bar', data: months6.map((r) => r.income), barMaxWidth: 16, itemStyle: { color: incomeCol, borderRadius: [4, 4, 0, 0] } },
          { name: '支出', type: 'bar', data: months6.map((r) => r.expense), barMaxWidth: 16, itemStyle: { color: expenseCol, borderRadius: [4, 4, 0, 0] } },
          {
            name: '结余', type: 'line', data: months6.map((r) => r.net),
            symbol: 'circle', symbolSize: 5, smooth: false,
            lineStyle: { color: cssVar('--accent') || '#2f699e', width: 2 },
            itemStyle: { color: surface, borderColor: cssVar('--accent') || '#2f699e', borderWidth: 1.8 },
          },
        ],
      });
      S.charts.push(chart);
    }

    const top5El = $('#chart-top5');
    if (top5El) {
      const exp = activeTxs().filter((t) => t.time.startsWith(m + '-') && t.type === 'expense')
        .sort((a, b) => b.amount_cents - a.amount_cents || (a.time < b.time ? 1 : -1)).slice(0, 5);
      const labels = exp.map((t) => {
        const title = (t.note || '').trim() || txTitle(t);
        const short = Array.from(title).length > 10 ? Array.from(title).slice(0, 10).join('') + '…' : title;
        return `${t.time.slice(5, 10)} ${short}`;
      });
      const chart = chartLib.init(top5El);
      chart.setOption({
        animationDuration: 350,
        grid: { left: 8, right: 66, top: 6, bottom: 2, containLabel: true },
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          backgroundColor: surface,
          borderColor: grid,
          textStyle: { color: cssVar('--text') || '#222', fontSize: 12 },
          formatter: (params) => {
            const p = params[0];
            const t = exp[p.dataIndex];
            const acc = accountById(t.account_id);
            return `${t.time}<br/>${escapeHtml((t.note || '').trim() || txTitle(t))}<br/>支出：¥${fmtNumber(t.amount_cents)}${acc ? '<br/>账户：' + escapeHtml(acc.name) : ''}`;
          },
        },
        xAxis: {
          type: 'value',
          splitLine: { lineStyle: { color: grid, type: 'dashed' } },
          axisLabel: { show: false },
        },
        yAxis: {
          type: 'category',
          inverse: true,
          data: labels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: textColor, fontSize: 11, width: 132, overflow: 'truncate' },
        },
        series: [{
          type: 'bar',
          data: exp.map((t) => t.amount_cents),
          barMaxWidth: 16,
          itemStyle: { color: expenseCol, borderRadius: [0, 5, 5, 0] },
          label: {
            show: true, position: 'right', color: cssVar('--text') || '#222', fontSize: 11,
            formatter: (p) => `¥${fmtNumber(p.value)}`,
          },
        }],
      });
      S.charts.push(chart);
    }

    const pieEl = $('#chart-pie');
    if (pieEl && rows.length > 0) {
      const chart = chartLib.init(pieEl);
      chart.setOption({
        animationDuration: 350,
        tooltip: {
          trigger: 'item',
          backgroundColor: surface,
          borderColor: grid,
          textStyle: { color: cssVar('--text') || '#222', fontSize: 12 },
          formatter: (p) => `${p.name}<br/>¥${fmtNumber(p.value)}（${p.percent}%）`,
        },
        legend: { bottom: 0, type: 'scroll', textStyle: { color: textColor, fontSize: 11 }, itemWidth: 10, itemHeight: 10 },
        series: [{
          type: 'pie',
          radius: ['44%', '68%'],
          center: ['50%', '43%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: surface, borderWidth: 2, borderRadius: 4 },
          label: { show: false },
          data: rows.map((r) => ({ name: r.name, value: r.cents, itemStyle: { color: r.color } })),
        }],
      });
      S.charts.push(chart);
    }
  });
}

// ---------- 资产与分类管理 ----------

function eyeIcon(hidden) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/>
    <circle cx="12" cy="12" r="2.7"/>
    ${hidden ? '<path d="M4 4l16 16"/>' : ''}
  </svg>`;
}

function renderAssetsPage() {
  const total = totals();
  const bal = accountBalances();
  const hide = S.hideAssets;
  const accounts = activeAccounts().slice().sort((a, b) => (Number(b.starred) - Number(a.starred)) || (a.sort_order - b.sort_order));
  const activeAccs = accounts.filter((a) => !a.archived);
  const archivedAccs = accounts.filter((a) => a.archived);
  const catsExp = activeCategories('expense').slice().sort((a, b) => (Number(a.archived) - Number(b.archived)) || a.sort_order - b.sort_order);
  const catsInc = activeCategories('income').slice().sort((a, b) => (Number(a.archived) - Number(b.archived)) || a.sort_order - b.sort_order);
  const mask = (cents) => hide ? '***' : fmtYuan(cents);

  const catList = (list, kind) => `<div>
    <div class="row between" style="margin-bottom:6px"><div class="section-title">${kind === 'expense' ? '支出分类' : '收入分类'}</div>
      ${S.desktop ? '' : `<button type="button" class="btn-link" data-add-cat="${kind}">＋ 新增</button>`}</div>
    <div class="manage-list">${list.map((c) => {
      const inner = `<span class="icon-badge sm" style="background:${safeColor(c.color)}">${escapeHtml(c.icon)}</span>
        <span class="name ${c.archived ? 'off' : ''}">${escapeHtml(c.name)}</span>
        ${c.archived ? '<span class="tag-mini off">已停用</span>' : ''}`;
      return S.desktop
        ? `<div class="manage-item">${inner}</div>`
        : `<button type="button" class="manage-item" data-cat-edit="${escapeHtml(c.id)}">${inner}</button>`;
    }).join('')}</div>
  </div>`;

  const assetRow = (a) => {
    const v = bal.get(a.id) || 0;
    const inner = `<span class="icon-badge" style="background:${safeColor(a.color)}">${escapeHtml(a.icon)}</span>
      <div class="asset-info">
        <div class="asset-name">${escapeHtml(a.name)}${a.starred ? ' <span class="tag-mini">主账户</span>' : ''}${a.archived ? ' <span class="tag-mini off">已停用</span>' : ''}</div>
        <div class="asset-sub">${escapeHtml(accountKindLabel(a.kind))} · 期初 ${fmtYuan(a.initial_cents)}</div>
      </div>
      <div class="asset-bal ${v < 0 ? 'expense-text' : ''}">${mask(v)}</div>
      ${S.desktop ? '' : '<span class="asset-chev">›</span>'}`;
    return S.desktop
      ? `<div class="asset-card">${inner}</div>`
      : `<button type="button" class="asset-card asset-row-btn" data-account-edit="${escapeHtml(a.id)}">${inner}</button>`;
  };

  const groups = [
    ['online', '网络账户'],
    ['cash', '现金'],
    ['bank', '银行卡'],
  ];
  let accountGroupsHtml = '';
  for (const [kind, label] of groups) {
    const list = activeAccs.filter((a) => (a.kind || 'online') === kind);
    if (!list.length) continue;
    const sum = list.reduce((s, a) => s + (bal.get(a.id) || 0), 0);
    accountGroupsHtml += `<div class="asset-group">
      <div class="asset-group-title"><span>${label} · ${list.length} 个</span><span>${mask(sum)}</span></div>
      <div class="card flush asset-group-card">${list.map(assetRow).join('')}</div>
    </div>`;
  }
  if (archivedAccs.length) {
    accountGroupsHtml += `<div class="asset-group">
      <div class="asset-group-title"><span>已停用账户 · ${archivedAccs.length} 个</span><span>${mask(archivedAccs.reduce((s, a) => s + (bal.get(a.id) || 0), 0))}</span></div>
      <div class="card flush asset-group-card">${archivedAccs.map(assetRow).join('')}</div>
    </div>`;
  }

  let html = `<div class="page-head">
    <div><div class="page-title">资产</div><div class="page-sub">${S.desktop ? '账户余额与分类总览 · 只读' : '账户、分类与余额管理'}</div></div>
    ${S.desktop ? '<span class="readonly-tag">只读</span>' : ''}
  </div>
  <div class="assets-summary">
    <div class="as-top">
      <div class="as-title">净资产</div>
      <button type="button" class="eye-btn" id="assets-eye" aria-label="${hide ? '显示金额' : '隐藏金额'}" title="${hide ? '显示金额' : '隐藏金额'}">${eyeIcon(hide)}</button>
    </div>
    <div class="as-net">${hide ? '***' : `<span class="unit">¥</span>${fmtNumber(total.net)}`}</div>
    <div class="as-grid">
      <div class="as-item"><div class="as-label">总资产</div><div class="as-val">${hide ? '***' : fmtNumber(total.assets)}</div></div>
      <div class="as-item"><div class="as-label">总负债</div><div class="as-val">${hide ? '***' : fmtNumber(total.liabilities)}</div></div>
    </div>
  </div>
  ${accountGroupsHtml || '<div class="card empty mt-12"><div class="empty-sub">还没有账户</div></div>'}
  <div class="card mt-12" id="assets-cat-card">
    <div class="card-head"><div class="section-title">分类管理</div><span class="tiny muted">${S.desktop ? '管理请到安卓端' : '点分类可改名、换图标或停用'}</span></div>
    <div class="manage-grid">${catList(catsExp, 'expense')}${catList(catsInc, 'income')}</div>
  </div>
  ${S.desktop ? '' : '<button type="button" class="fab" data-account-add aria-label="新增账户"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>'}`;
  return html;
}

function bindAssetsPage() {
  const view = $('#view');
  const eye = $('#assets-eye');
  if (eye) eye.addEventListener('click', () => {
    S.hideAssets = !S.hideAssets;
    try { localStorage.setItem('jiancai.hideAssets', S.hideAssets ? '1' : '0'); } catch { /* 忽略 */ }
    renderAll(true);
  });
  if (!S.desktop) {
    $$('[data-account-add]', view).forEach((b) => b.addEventListener('click', () => openAccountModal(null)));
    $$('[data-account-edit]', view).forEach((b) => b.addEventListener('click', () => openAccountModal(accountById(b.dataset.accountEdit))));
    $$('[data-cat-edit]', view).forEach((b) => b.addEventListener('click', () => openCategoryModal(categoryById(b.dataset.catEdit), null)));
    $$('[data-add-cat]', view).forEach((b) => b.addEventListener('click', () => openCategoryModal(null, b.dataset.addCat)));
  }
}

function openAccountModal(account) {
  if (S.desktop) return;
  const editing = !!account;
  const acc = account || { name: '', kind: 'online', initial_cents: 0, icon: '', color: '#2f699e', starred: false, archived: false };
  const body = `<div class="form-grid">
      <div class="field full"><label for="acc-name">账户名称</label><input class="input" id="acc-name" maxlength="30" placeholder="例如：支付宝" value="${escapeHtml(acc.name)}"></div>
      <div class="field"><label for="acc-kind">账户类型</label><select class="input" id="acc-kind">
        <option value="online" ${acc.kind === 'online' ? 'selected' : ''}>网络账户</option>
        <option value="cash" ${acc.kind === 'cash' ? 'selected' : ''}>现金</option>
        <option value="bank" ${acc.kind === 'bank' ? 'selected' : ''}>银行卡</option>
      </select></div>
      <div class="field"><label for="acc-initial">期初余额（元）</label><input class="input" id="acc-initial" inputmode="decimal" value="${escapeHtml(fmtNumber(acc.initial_cents || 0).replace(/,/g, ''))}"></div>
      <div class="field"><label for="acc-icon">图标（1～2 个字）</label><input class="input" id="acc-icon" maxlength="2" placeholder="如：支" value="${escapeHtml(acc.icon || '')}"></div>
      <div class="field"><label for="acc-color">图标底色</label><input class="input" id="acc-color" type="color" style="padding:3px;height:42px" value="${safeColor(acc.color)}"></div>
      <label class="row full" style="gap:8px;font-size:13px;color:var(--text-2)"><input type="checkbox" id="acc-star" ${acc.starred ? 'checked' : ''}> 设为主账户（排在前面）</label>
    </div>
    <div class="tiny muted mt-12">修改期初余额会改变当前余额，已记流水不变。</div>`;
  const foot = `${editing ? `<button type="button" class="btn danger" id="acc-archive" style="margin-right:auto">${acc.archived ? '启用账户' : '停用账户'}</button>` : ''}
    <button type="button" class="btn ghost" data-modal-close>取消</button>
    <button type="button" class="btn primary" id="acc-save">保存</button>`;
  const modal = openModal(modalShell(editing ? '编辑账户' : '新增账户', body, foot));
  $('#acc-save', modal).addEventListener('click', async () => {
    const name = $('#acc-name', modal).value.trim();
    if (!name) { toast('请输入账户名称', 'error'); return; }
    const initialRaw = $('#acc-initial', modal).value.trim();
    const initial = yuanToCents(initialRaw || '0', true);
    if (initial === null) { toast('期初余额格式不对（最多两位小数）', 'error'); return; }
    const input = {
      id: editing ? acc.id : null,
      name, kind: $('#acc-kind', modal).value,
      icon: $('#acc-icon', modal).value.trim() || null,
      color: $('#acc-color', modal).value || null,
      initial_cents: initial,
      starred: $('#acc-star', modal).checked,
      archived: editing ? acc.archived : false,
      sort_order: editing ? acc.sort_order : null,
    };
    const btn = $('#acc-save', modal); btn.disabled = true;
    try {
      const snap = await invoke('account_save', { input });
      S.snapshot = snap;
      closeModal();
      toast(editing ? '账户已更新' : '账户已新增');
      renderAll(true);
    } catch (e) { toast('保存账户失败：' + (e?.message || e), 'error'); btn.disabled = false; }
  });
  const arch = $('#acc-archive', modal);
  if (arch) arch.addEventListener('click', async () => {
    const next = !acc.archived;
    const ok = await confirmDialog(next ? '停用这个账户？' : '重新启用这个账户？', next ? '停用后不能再选，历史流水保留。' : '启用后可继续记账。', { confirmText: next ? '停用' : '启用', danger: next });
    if (!ok) return;
    try {
      const snap = await invoke('account_archive', { id: acc.id, archived: next });
      S.snapshot = snap;
      closeModal();
      toast(next ? '账户已停用' : '账户已启用');
      renderAll(true);
    } catch (e) { toast('操作失败：' + (e?.message || e), 'error'); }
  });
}

function openCategoryModal(cat, kindArg) {
  if (S.desktop) return;
  const editing = !!cat;
  const c = cat || { name: '', kind: kindArg || 'expense', icon: '', color: kindArg === 'income' ? '#2e7a57' : '#b5523c', archived: false };
  const body = `<div class="form-grid">
      <div class="field full"><label for="cat-name">分类名称</label><input class="input" id="cat-name" maxlength="20" placeholder="例如：日常餐饮" value="${escapeHtml(c.name)}"></div>
      <div class="field"><label for="cat-kind">类型</label><select class="input" id="cat-kind">
        <option value="expense" ${c.kind === 'expense' ? 'selected' : ''}>支出</option>
        <option value="income" ${c.kind === 'income' ? 'selected' : ''}>收入</option>
      </select></div>
      <div class="field"><label for="cat-icon">图标（1～2 个字）</label><input class="input" id="cat-icon" maxlength="2" placeholder="如：餐" value="${escapeHtml(c.icon || '')}"></div>
      <div class="field"><label for="cat-color">图标底色</label><input class="input" id="cat-color" type="color" style="padding:3px;height:42px" value="${safeColor(c.color)}"></div>
    </div>`;
  const foot = `${editing ? `<button type="button" class="btn danger" id="cat-archive" style="margin-right:auto">${c.archived ? '启用分类' : '停用分类'}</button>` : ''}
    <button type="button" class="btn ghost" data-modal-close>取消</button>
    <button type="button" class="btn primary" id="cat-save">保存</button>`;
  const modal = openModal(modalShell(editing ? '编辑分类' : '新增分类', body, foot));
  $('#cat-save', modal).addEventListener('click', async () => {
    const name = $('#cat-name', modal).value.trim();
    if (!name) { toast('请输入分类名称', 'error'); return; }
    const input = {
      id: editing ? c.id : null,
      name, kind: $('#cat-kind', modal).value,
      icon: $('#cat-icon', modal).value.trim() || null,
      color: $('#cat-color', modal).value || null,
      archived: editing ? c.archived : false,
      sort_order: editing ? c.sort_order : null,
    };
    const btn = $('#cat-save', modal); btn.disabled = true;
    try {
      const snap = await invoke('category_save', { input });
      S.snapshot = snap;
      closeModal();
      toast(editing ? '分类已更新' : '分类已新增');
      renderAll(true);
    } catch (e) { toast('保存分类失败：' + (e?.message || e), 'error'); btn.disabled = false; }
  });
  const arch = $('#cat-archive', modal);
  if (arch) arch.addEventListener('click', async () => {
    const next = !c.archived;
    const ok = await confirmDialog(next ? '停用这个分类？' : '重新启用这个分类？', next ? '停用后不能再选，历史流水保留。' : '启用后可继续使用。', { confirmText: next ? '停用' : '启用', danger: next });
    if (!ok) return;
    try {
      const snap = await invoke('category_archive', { id: c.id, archived: next });
      S.snapshot = snap;
      closeModal();
      toast(next ? '分类已停用' : '分类已启用');
      renderAll(true);
    } catch (e) { toast('操作失败：' + (e?.message || e), 'error'); }
  });
}

// ---------- 预算 ----------

function openBudgetModal(month) {
  if (S.desktop) return;
  month = (typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)) ? month : currentMonth();
  const b = getBudget(month);
  const sum = monthSummary(month);
  const monthText = monthLabel(month);
  const body = `<div class="tiny muted">${escapeHtml(monthText)} 已支出 <b style="color:var(--text)">${fmtYuan(sum.expense)}</b></div>
    <div class="field mt-12"><label for="budget-input">${escapeHtml(monthText)}总预算（元）</label>
      <input class="input" id="budget-input" inputmode="decimal" placeholder="例如：1500" value="${b ? escapeHtml(fmtNumber(b.total_cents).replace(/,/g, '')) : ''}"></div>
    <div class="tiny muted mt-8">预算按月分开保存，不会覆盖其他月份的记录。</div>`;
  const modal = openModal(modalShell(`设置 ${monthText} 预算`, body, '<button type="button" class="btn ghost" data-modal-close>取消</button><button type="button" class="btn primary" id="budget-save">保存</button>'));
  $('#budget-save', modal).addEventListener('click', async () => {
    const raw = $('#budget-input', modal).value.trim();
    const cents = yuanToCents(raw, false);
    if (cents === null) { toast('请输入正确的预算金额（最多两位小数）', 'error'); return; }
    const btn = $('#budget-save', modal); btn.disabled = true;
    try {
      const snap = await invoke('budget_set', { month, totalCents: cents });
      S.snapshot = snap;
      closeModal();
      toast(`${monthText}预算已保存`);
      renderAll(true);
    } catch (e) { toast('保存预算失败：' + (e?.message || e), 'error'); btn.disabled = false; }
  });
}

// ---------- 外币换算彩蛋（仅安卓） ----------

function openFxEggModal() {
  if (S.desktop) return;
  const current = getFxRule();
  const body = `<div class="field"><label for="fx-rule-input">换算格式</label>
      <input class="input" id="fx-rule-input" maxlength="40" autocomplete="off" placeholder="1美元=7.2人民币" value="${escapeHtml(current ? current.text : '')}">
      <div class="hint">按“1外币=多少人民币”填写，如 1美元=7.2；留空即关闭。</div></div>
    <div class="tiny muted mt-8">长按流水或首页金额显示约合外币，松手消失；仅安卓端生效，不改账本数字。</div>`;
  const modal = openModal(modalShell('外币换算彩蛋', body,
    '<button type="button" class="btn ghost" data-modal-close>取消</button><button type="button" class="btn primary" id="fx-rule-save">保存</button>'));
  const input = $('#fx-rule-input', modal);
  $('#fx-rule-save', modal).addEventListener('click', () => {
    const raw = input.value.trim();
    if (!raw) {
      try { localStorage.removeItem(FX_EGG_KEY); } catch { /* 忽略 */ }
      closeModal();
      toast('外币换算彩蛋已关闭');
      renderAll(true);
      return;
    }
    const parsed = parseFxRule(raw);
    if (!parsed) { toast('格式不对，请按“1美元=7.2人民币”填写', 'error'); return; }
    try { localStorage.setItem(FX_EGG_KEY, parsed.text); } catch { /* 忽略 */ }
    closeModal();
    toast(`外币换算已开启：${parsed.text}`);
    renderAll(true);
  });
}

// ---------- 流水详情 / 编辑 ----------

function startEditTx(tx) {
  S.record = {
    type: tx.type,
    categoryId: tx.category_id || null,
    accountId: tx.account_id,
    toAccountId: tx.to_account_id || null,
    time: tx.time,
    timeAuto: false,
    note: tx.note || '',
    editingId: tx.id,
    amount: fmtNumber(tx.amount_cents).replace(/,/g, ''),
    terms: [],
  };
  closeModal();
  S.tab = 'record';
  renderAll(false);
}

function openTxDetail(id) {
  const t = activeTxs().find((x) => x.id === id);
  if (!t) { toast('这笔流水不存在或已删除', 'error'); return; }
  const cmap = categoryMap();
  const amap = accountMap();
  const cat = t.category_id ? cmap.get(t.category_id) : null;
  const from = amap.get(t.account_id);
  const to = t.to_account_id ? amap.get(t.to_account_id) : null;
  const rows = [
    ['类型', typeLabel(t.type)],
    ['金额', `<span class="${txAmountClass(t)} num" style="font-weight:700">${escapeHtml(txAmountNoSign(t))}</span>`],
    t.type === 'transfer' ? ['转出账户', escapeHtml(from?.name || '未知')] : ['分类', escapeHtml(cat?.name || '未分类')],
    t.type === 'transfer' ? ['转入账户', escapeHtml(to?.name || '未知')] : ['账户', escapeHtml(from?.name || '未知')],
    ['时间', escapeHtml(t.time)],
  ];
  if (t.note) rows.push(['备注', escapeHtml(t.note)]);
  if (t.tags && t.tags.length) rows.push(['标签', escapeHtml(t.tags.join('、'))]);
  let body = `<dl class="detail-grid">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
  if (S.desktop) body += `<div class="tiny muted mt-12">Windows 看板为只读模式，修改或删除请到安卓端操作。</div>`;
  let foot = '<button type="button" class="btn ghost" data-modal-close>关闭</button>';
  if (!S.desktop) {
    foot = `<button type="button" class="btn danger" id="tx-del" style="margin-right:auto">删除</button>
      <button type="button" class="btn" data-modal-close>关闭</button>
      <button type="button" class="btn primary" id="tx-edit">修改</button>`;
  }
  const modal = openModal(modalShell('流水详情', body, foot));
  if (!S.desktop) {
    $('#tx-edit', modal)?.addEventListener('click', () => startEditTx(t));
    $('#tx-del', modal)?.addEventListener('click', async () => {
      const ok = await confirmDialog('删除这笔流水？', '删除后不再计入统计和账户余额。', { confirmText: '删除', danger: true });
      if (!ok) return;
      try {
        const snap = await invoke('tx_delete', { id: t.id });
        S.snapshot = snap;
        closeModal();
        toast('已删除');
        renderAll(true);
      } catch (e) { toast('删除失败：' + (e?.message || e), 'error'); }
    });
  }
}

function txAmountNoSign(t) {
  return typeLabel(t.type) === '支出' || typeLabel(t.type) === '收入' ? fmtYuan(t.amount_cents) : fmtYuan(t.amount_cents);
}

// ---------- 同步冲突 ----------

function parseJsonSafe(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function describeConflictRecord(entity, rec) {
  if (!rec) return { main: '（无记录）', sub: '' };
  if (entity === 'transaction') {
    if (rec.type === undefined && rec.tx_type) rec = { ...rec, type: rec.tx_type };
    const type = rec.type || 'expense';
    const cat = rec.category_id ? categoryById(rec.category_id) : null;
    const acc = accountById(rec.account_id);
    const to = rec.to_account_id ? accountById(rec.to_account_id) : null;
    const main = `${typeLabel(type)} ${fmtYuan(rec.amount_cents || 0)} · ${type === 'transfer' ? '转入 ' + (to?.name || '未知') : (cat?.name || '未分类')}`;
    const sub = `${rec.time || ''} · ${acc?.name || '未知账户'}${rec.note ? ' · ' + rec.note : ''}`;
    return { main, sub };
  }
  if (entity === 'account') {
    return { main: rec.name || '账户', sub: `期初 ${fmtYuan(rec.initial_cents || 0)} · ${accountKindLabel(rec.kind || 'online')}` };
  }
  if (entity === 'category') {
    return { main: rec.name || '分类', sub: rec.kind === 'income' ? '收入分类' : '支出分类' };
  }
  if (entity === 'budget') {
    return { main: `${monthLabel(rec.month || '')} 预算 ${fmtYuan(rec.total_cents || 0)}`, sub: `更新于 ${formatSyncTime(rec.updated_at)}` };
  }
  return { main: JSON.stringify(rec).slice(0, 60), sub: '' };
}

function conflictItemHtml(cf) {
  const entityLabel = { transaction: '流水', account: '账户', category: '分类', budget: '预算' }[cf.entity] || cf.entity;
  if (cf.entity === 'budget') {
    const local = parseJsonSafe(cf.local_json) || {};
    const remote = parseJsonSafe(cf.remote_json) || {};
    return `<div class="conflict-item" data-conflict-id="${escapeHtml(cf.id)}">
      <div class="conflict-note">${escapeHtml(entityLabel)}冲突：${escapeHtml(cf.note)}</div>
      <div class="conflict-sides">
        <div class="conflict-side"><div class="side-tag">本机版本</div><div class="side-main">${escapeHtml(fmtYuan(local.total_cents || 0))}</div></div>
        <div class="conflict-side"><div class="side-tag">云端版本</div><div class="side-main">${escapeHtml(fmtYuan(remote.total_cents || 0))}</div></div>
      </div>
      <div class="conflict-actions">
        <button type="button" class="btn small" data-cf-keep="local">用本机预算</button>
        <button type="button" class="btn small" data-cf-keep="remote">用云端预算</button>
        <button type="button" class="btn small ghost" data-cf-keep="both">保留当前</button>
      </div>
    </div>`;
  }
  const primaryPool = cf.entity === 'transaction' ? S.snapshot.transactions : cf.entity === 'account' ? S.snapshot.accounts : S.snapshot.categories;
  const primary = primaryPool.find((x) => x.id === cf.primary_id);
  const dup = cf.duplicate_id ? primaryPool.find((x) => x.id === cf.duplicate_id) : null;
  const pd = describeConflictRecord(cf.entity, primary);
  let sides = `<div class="conflict-sides">
    <div class="conflict-side"><div class="side-tag">${dup ? '主记录（保留）' : '已保留的记录'}</div>
      <div class="side-main">${escapeHtml(pd.main)}</div><div class="side-sub">${escapeHtml(pd.sub)}</div></div>`;
  if (dup) {
    const dd = describeConflictRecord(cf.entity, dup);
    sides += `<div class="conflict-side"><div class="side-tag">冲突副本</div>
      <div class="side-main">${escapeHtml(dd.main)}</div><div class="side-sub">${escapeHtml(dd.sub)}</div></div>`;
  }
  sides += '</div>';
  let actions = '';
  if (dup) {
    actions = `<button type="button" class="btn small" data-cf-keep="primary">只保留主记录</button>
      <button type="button" class="btn small" data-cf-keep="duplicate">只保留冲突副本</button>
      <button type="button" class="btn small ghost" data-cf-keep="both">两份都保留</button>`;
  } else {
    actions = `<button type="button" class="btn small soft" data-cf-keep="both">知道了，保留这份</button>`;
  }
  return `<div class="conflict-item" data-conflict-id="${escapeHtml(cf.id)}">
    <div class="conflict-note">${escapeHtml(entityLabel)}冲突：${escapeHtml(cf.note)}</div>
    ${sides}
    <div class="conflict-actions">${actions}</div>
  </div>`;
}

function openConflictModal() {
  if (S.desktop) return;
  const conflicts = S.snapshot?.conflicts || [];
  if (conflicts.length === 0) { toast('现在没有待处理的同步冲突'); return; }
  const body = `<div class="tiny muted" style="margin-bottom:10px">两边都改过的记录会保留两份，请逐条选择要留下的版本。</div>
    ${conflicts.map(conflictItemHtml).join('')}`;
  const modal = openModal(modalShell(`同步冲突（${conflicts.length}）`, body, '<button type="button" class="btn" data-modal-close>稍后处理</button>', { size: 'wide' }));
  $$('[data-conflict-id]', modal).forEach((item) => {
    const cid = item.dataset.conflictId;
    $$('[data-cf-keep]', item).forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const snap = await invoke('conflict_resolve', { conflictId: cid, keep: btn.dataset.cfKeep });
        S.snapshot = snap;
        if ((snap.conflicts || []).length === 0) {
          closeModal();
          toast('冲突已全部处理');
          renderAll(true);
        } else {
          openConflictModal();
          renderAll(true);
        }
      } catch (e) {
        toast('处理冲突失败：' + (e?.message || e), 'error');
        btn.disabled = false;
      }
    }));
  });
}

// ---------- 设置 / 我的 ----------

/* ==================== 分析页：月度体检 + 年度小结 ==================== */

function medianOf(values) {
  if (!values.length) return 0;
  const a = values.slice().sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function quantileOf(sortedAsc, q) {
  if (!sortedAsc.length) return 0;
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo);
}

function deltaInfo(cur, prev, higherIsGood) {
  const diff = cur - prev;
  if (prev === 0) {
    if (cur === 0) return { text: '持平', cls: '' };
    return { text: '上月为 0', cls: higherIsGood ? 'income-text' : 'expense-text' };
  }
  if (Math.abs(diff) < 1) return { text: '持平', cls: '' };
  const up = diff > 0;
  const pct = Math.abs(diff / Math.abs(prev) * 100);
  const cls = up === higherIsGood ? 'income-text' : 'expense-text';
  return { text: `${up ? '↑' : '↓'} ${pct.toFixed(1)}%`, cls };
}

function renderAnalysisPage() {
  const m = S.analysis.month;
  const prevM = shiftMonth(m, -1);
  const sum = monthSummary(m);
  const prev = monthSummary(prevM);
  const monthTxs = activeTxs().filter((t) => t.time.startsWith(m + '-'));
  const expTxs = monthTxs.filter((t) => t.type === 'expense');
  const expTotal = sum.expense;
  const expCount = expTxs.length;
  const avgExp = expCount ? expTotal / expCount : 0;
  const medianExp = medianOf(expTxs.map((t) => t.amount_cents));
  const maxExp = expTxs.reduce((mx, t) => Math.max(mx, t.amount_cents), 0);
  const savingsRate = sum.income > 0 ? (sum.net / sum.income * 100) : null;
  const budget = getBudget(m);
  const budgetPct = budget && budget.total_cents > 0 ? expTotal / budget.total_cents * 100 : null;
  const dExp = deltaInfo(sum.expense, prev.expense, false);
  const dInc = deltaInfo(sum.income, prev.income, true);
  const dNet = deltaInfo(sum.net, prev.net, true);

  // 分类涨幅榜（本月 vs 上月）
  const cmap = categoryMap();
  const catCur = new Map();
  const catPrev = new Map();
  for (const t of activeTxs()) {
    if (t.type !== 'expense') continue;
    const ym = t.time.slice(0, 7);
    const key = t.category_id || '__none__';
    if (ym === m) catCur.set(key, (catCur.get(key) || 0) + t.amount_cents);
    else if (ym === prevM) catPrev.set(key, (catPrev.get(key) || 0) + t.amount_cents);
  }
  const catKeys = new Set([...catCur.keys(), ...catPrev.keys()]);
  const catRows = Array.from(catKeys).map((id) => {
    const c = id !== '__none__' ? cmap.get(id) : null;
    return {
      id, cur: catCur.get(id) || 0, prev: catPrev.get(id) || 0,
      name: c?.name || '未分类', icon: c?.icon || '类', color: safeColor(c?.color, '#2f699e'),
    };
  }).filter((r) => r.cur > 0 || r.prev > 0)
    .sort((a, b) => b.cur - a.cur || (b.cur - b.prev) - (a.cur - a.prev))
    .slice(0, 6);

  // 偏高消费日：箱线图常用的 Q3 + 1.5×IQR 规则
  const dailyExp = Array.from({ length: daysInMonth(m) }, (_, i) => ({ day: i + 1, cents: 0 }));
  for (const t of expTxs) {
    const d = Number(t.time.slice(8, 10));
    if (d >= 1 && d <= dailyExp.length) dailyExp[d - 1].cents += t.amount_cents;
  }
  const spendingDays = dailyExp.filter((d) => d.cents > 0);
  let outlierDays = [];
  let outlierNote = '';
  let outlierThreshold = 0;
  if (spendingDays.length < 4) {
    outlierNote = '本月有支出的天数不足 4 天，暂时看不出偏高日。';
  } else {
    const sorted = spendingDays.map((d) => d.cents).sort((a, b) => a - b);
    const q1 = quantileOf(sorted, 0.25);
    const q3 = quantileOf(sorted, 0.75);
    const iqr = q3 - q1;
    outlierThreshold = q3 + 1.5 * iqr;
    outlierDays = spendingDays.filter((d) => d.cents > outlierThreshold && d.cents > q3)
      .sort((a, b) => b.cents - a.cents);
    if (!outlierDays.length) outlierNote = '这个月没有明显偏高的消费日，花销比较均匀。';
  }

  // 年度小结
  const year = S.analysis.year;
  const yearTxs = activeTxs().filter((t) => t.time.startsWith(String(year) + '-'));
  const recordedMonths = new Set(yearTxs.map((t) => t.time.slice(0, 7)));
  const monthCount = recordedMonths.size;
  const yearInc = yearTxs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_cents, 0);
  const yearExp = yearTxs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_cents, 0);
  const yearNet = yearInc - yearExp;
  const yearSave = yearInc > 0 ? yearNet / yearInc * 100 : null;
  let annualHtml = '';
  if (monthCount < 9) {
    annualHtml = `<div class="annual-empty">
      <div class="annual-empty-title">该年数据不足，请多攒攒数据。</div>
      <div class="annual-empty-sub">${year} 年已有 ${monthCount} 个月有记账，满 9 个月后再来看年度小结。</div>
    </div>`;
  } else {
    const yearExpTxs = yearTxs.filter((t) => t.type === 'expense');
    const avgMonthExp = yearExpTxs.length ? yearExp / monthCount : 0;
    const maxTx = yearExpTxs.reduce((mx, t) => Math.max(mx, t.amount_cents), 0);
    const catYear = new Map();
    for (const t of yearExpTxs) {
      const id = t.category_id || '__none__';
      catYear.set(id, (catYear.get(id) || 0) + t.amount_cents);
    }
    const topYearCats = Array.from(catYear.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, cents]) => {
      const c = id !== '__none__' ? cmap.get(id) : null;
      return { name: c?.name || '未分类', icon: c?.icon || '类', color: safeColor(c?.color, '#2f699e'), cents };
    });
    const monthExp = Array.from({ length: 12 }, (_, i) => {
      const ym = `${year}-${pad2(i + 1)}`;
      return yearTxs.filter((t) => t.time.startsWith(ym + '-') && t.type === 'expense').reduce((s, t) => s + t.amount_cents, 0);
    });
    const maxMonthIdx = monthExp.reduce((best, v, i) => (v > monthExp[best] ? i : best), 0);
    const quarters = [1, 2, 3, 4].map((q) => {
      const mos = [q * 3 - 2, q * 3 - 1, q * 3];
      let inc = 0, exp = 0, cnt = 0;
      for (const mo of mos) {
        const prefix = `${year}-${pad2(mo)}-`;
        for (const t of yearTxs) {
          if (!t.time.startsWith(prefix)) continue;
          cnt++;
          if (t.type === 'income') inc += t.amount_cents;
          else if (t.type === 'expense') exp += t.amount_cents;
        }
      }
      return { q, inc, exp, cnt };
    });
    const partialNote = monthCount < 12 ? `<div class="tiny muted mt-8">今年还差 ${12 - monthCount} 个月满一年，以下先按已有的 ${monthCount} 个月统计。</div>` : '';
    annualHtml = `${partialNote}
      <div class="analysis-grid mt-8">
        <div class="metric"><span>年度收入</span><b class="income-text">${fmtYuan(yearInc)}</b></div>
        <div class="metric"><span>年度支出</span><b class="expense-text">${fmtYuan(yearExp)}</b></div>
        <div class="metric"><span>年度结余</span><b class="${yearNet >= 0 ? 'income-text' : 'expense-text'}">${yearNet >= 0 ? '+' : ''}${fmtYuan(yearNet, { symbol: false })}</b></div>
        <div class="metric"><span>储蓄率</span><b>${yearSave === null ? '—' : yearSave.toFixed(1) + '%'}</b></div>
        <div class="metric"><span>记账月份</span><b>${monthCount} 个月</b></div>
        <div class="metric"><span>月均支出</span><b>${fmtYuan(avgMonthExp)}</b></div>
        <div class="metric"><span>最高支出月</span><b>${monthExp[maxMonthIdx] > 0 ? (maxMonthIdx + 1) + '月 · ' + fmtYuan(monthExp[maxMonthIdx]) : '—'}</b></div>
        <div class="metric"><span>最大单笔</span><b>${maxTx ? fmtYuan(maxTx) : '—'}</b></div>
      </div>
      <div id="chart-year" class="chart-box chart-box-year mt-12"></div>
      <div class="annual-sub-title mt-12">年度支出前 3 类</div>
      ${topYearCats.length ? topYearCats.map((c) => `
        <div class="analysis-cat-row compact">
          <span class="icon-badge sm" style="background:${c.color}">${escapeHtml(c.icon)}</span>
          <span class="ac-name">${escapeHtml(c.name)}</span>
          <b class="expense-text">${fmtYuan(c.cents)}</b>
        </div>`).join('') : '<div class="tiny muted mt-8">这一年还没有支出记录。</div>'}
      <div class="annual-sub-title mt-12">季度汇总</div>
      <div class="quarter-grid">
        ${quarters.map((q) => `<div class="quarter-item">
          <div class="q-title">第 ${q.q} 季度</div>
          ${q.cnt === 0 ? '<div class="tiny muted">暂无记录</div>' : `<div class="q-line"><span>支</span><b class="expense-text">${fmtNumber(q.exp)}</b></div><div class="q-line"><span>收</span><b class="income-text">${fmtNumber(q.inc)}</b></div>`}
        </div>`).join('')}
      </div>`;
  }

  return `<div class="page-head">
    <div><div class="page-title">分析</div><div class="page-sub">月度体检、偏高消费日与年度小结</div></div>
    <div class="month-switch">
      <button type="button" class="btn icon-only" id="analysis-prev" aria-label="上个月">‹</button>
      <div class="month-title">${escapeHtml(monthLabel(m))}</div>
      <button type="button" class="btn icon-only" id="analysis-next" aria-label="下个月">›</button>
    </div>
  </div>
  ${m !== currentMonth() ? '<div class="row mt-8" style="margin-top:-6px"><button type="button" class="btn-link" id="analysis-current">回到本月</button></div>' : ''}
  <div class="card mt-12">
    <div class="card-head">
      <div class="section-title">本月体检</div>
      <span class="tiny muted">对比 ${escapeHtml(monthLabel(prevM))}</span>
    </div>
    <div class="analysis-grid">
      <div class="metric"><span>收入</span><b class="income-text">${fmtYuan(sum.income)}</b></div>
      <div class="metric"><span>支出</span><b class="expense-text">${fmtYuan(sum.expense)}</b></div>
      <div class="metric"><span>结余</span><b class="${sum.net >= 0 ? 'income-text' : 'expense-text'}">${sum.net >= 0 ? '+' : ''}${fmtYuan(sum.net, { symbol: false })}</b></div>
      <div class="metric"><span>储蓄率</span><b>${savingsRate === null ? '—' : savingsRate.toFixed(1) + '%'}</b></div>
      <div class="metric"><span>支出较上月</span><b class="${dExp.cls}">${dExp.text}</b></div>
      <div class="metric"><span>收入较上月</span><b class="${dInc.cls}">${dInc.text}</b></div>
      <div class="metric"><span>结余较上月</span><b class="${dNet.cls}">${dNet.text}</b></div>
      <div class="metric"><span>预算完成率</span><b class="${budgetPct !== null && budgetPct > 100 ? 'expense-text' : ''}">${budgetPct === null ? '未设预算' : budgetPct.toFixed(1) + '%' + (budgetPct > 100 ? '（已超）' : '')}</b></div>
      <div class="metric"><span>支出笔数</span><b>${expCount} 笔</b></div>
      <div class="metric"><span>笔均支出</span><b>${fmtYuan(avgExp)}</b></div>
      <div class="metric"><span>支出中位数</span><b>${fmtYuan(medianExp)}</b></div>
      <div class="metric"><span>最大单笔支出</span><b>${maxExp ? fmtYuan(maxExp) : '—'}</b></div>
    </div>
    <div class="tiny muted mt-8">笔均、中位数、最大单笔和预算完成率均按本月支出计算。</div>
  </div>

  <div class="card mt-12">
    <div class="card-head">
      <div class="section-title">分类涨幅榜</div>
      <span class="tiny muted">和上月比，最多显示 6 类</span>
    </div>
    ${catRows.length === 0 ? '<div class="empty"><div class="empty-title">这个月和上月都还没有支出</div></div>' : catRows.map((r) => {
      const diff = r.cur - r.prev;
      let dText = '持平';
      let dCls = '';
      if (r.prev === 0 && r.cur > 0) { dText = `新增 ${fmtYuan(r.cur)}`; dCls = 'expense-text'; }
      else if (r.cur === 0) { dText = `少了 ${fmtYuan(r.prev)}`; dCls = 'income-text'; }
      else if (diff > 0) { dText = `+${fmtYuan(diff)}`; dCls = 'expense-text'; }
      else if (diff < 0) { dText = `-${fmtYuan(Math.abs(diff))}`; dCls = 'income-text'; }
      const pct = r.prev > 0 && diff !== 0 ? `（${diff > 0 ? '+' : ''}${(diff / r.prev * 100).toFixed(1)}%）` : '';
      return `<div class="analysis-cat-row">
        <span class="icon-badge sm" style="background:${r.color}">${escapeHtml(r.icon)}</span>
        <div class="ac-main"><span class="ac-name">${escapeHtml(r.name)}</span><span class="tiny muted">本月 ${fmtYuan(r.cur)} · 上月 ${fmtYuan(r.prev)}</span></div>
        <span class="ac-delta ${dCls}">${dText}${pct}</span>
      </div>`;
    }).join('')}
  </div>

  <div class="card mt-12">
    <div class="card-head">
      <div class="section-title">偏高消费日</div>
      <span class="tiny muted">${outlierDays.length ? `高于平时 ${fmtYuan(outlierThreshold)}` : '按箱线图常用规则估算'}</span>
    </div>
    ${outlierDays.length ? `<div class="outlier-list">${outlierDays.slice(0, 6).map((d) => {
      const ds = `${m}-${pad2(d.day)}`;
      return `<button type="button" class="outlier-row" data-open-cal-day="${ds}">
        <span><b>${m.slice(5, 7)}-${pad2(d.day)}</b> ${weekdayCn(ds)}</span>
        <span class="expense-text"><b>${fmtYuan(d.cents)}</b> ›</span>
      </button>`;
    }).join('')}</div>` : `<div class="annual-empty slim"><div class="annual-empty-sub">${escapeHtml(outlierNote || '这个月没有明显偏高的消费日。')}</div></div>`}
    <div class="tiny muted mt-8">“偏高”仅表示当天支出高于平时，大额消费也可能正常；点日期查看当天明细。</div>
  </div>

  <div class="card mt-12">
    <div class="card-head">
      <div class="section-title">年度小结</div>
      <div class="year-switch">
        <button type="button" class="btn icon-only sm" id="analysis-year-prev" aria-label="上一年">‹</button>
        <b>${year} 年</b>
        <button type="button" class="btn icon-only sm" id="analysis-year-next" aria-label="下一年">›</button>
      </div>
    </div>
    ${annualHtml}
  </div>`;
}

function renderAnalysisCharts() {
  requestAnimationFrame(() => {
    const el = $('#chart-year');
    const lib = window.echarts;
    if (!el || !lib) return;
    const year = S.analysis.year;
    const yearTxs = activeTxs().filter((t) => t.time.startsWith(String(year) + '-'));
    const inc = Array.from({ length: 12 }, (_, i) => {
      const ym = `${year}-${pad2(i + 1)}`;
      return yearTxs.filter((t) => t.time.startsWith(ym + '-') && t.type === 'income').reduce((s, t) => s + t.amount_cents, 0);
    });
    const exp = Array.from({ length: 12 }, (_, i) => {
      const ym = `${year}-${pad2(i + 1)}`;
      return yearTxs.filter((t) => t.time.startsWith(ym + '-') && t.type === 'expense').reduce((s, t) => s + t.amount_cents, 0);
    });
    const textColor = cssVar('--text-2') || '#666';
    const muted = cssVar('--muted') || '#999';
    const grid = cssVar('--chart-grid') || '#eee';
    const surface = cssVar('--surface') || '#fff';
    const chart = lib.init(el);
    chart.setOption({
      animationDuration: 350,
      legend: { top: 0, left: 0, itemWidth: 10, itemHeight: 8, textStyle: { color: textColor, fontSize: 11 }, data: ['收入', '支出'] },
      grid: { left: 8, right: 8, top: 30, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'axis', backgroundColor: surface, borderColor: grid,
        textStyle: { color: cssVar('--text') || '#222', fontSize: 12 },
        formatter: (params) => {
          const i = params[0]?.dataIndex ?? 0;
          return `${year}年${i + 1}月<br/>收入：¥${fmtNumber(inc[i])}<br/>支出：¥${fmtNumber(exp[i])}`;
        },
      },
      xAxis: {
        type: 'category', data: Array.from({ length: 12 }, (_, i) => `${i + 1}月`),
        axisLine: { lineStyle: { color: grid } }, axisTick: { show: false },
        axisLabel: { color: muted, fontSize: 10, interval: 0 },
      },
      yAxis: {
        type: 'value', splitLine: { lineStyle: { color: grid, type: 'dashed' } },
        axisLabel: { color: muted, fontSize: 10, formatter: (v) => v >= 10000 ? (v / 100).toFixed(0) + '元' : (v / 100).toFixed(0) },
      },
      series: [
        { name: '收入', type: 'bar', data: inc, barMaxWidth: 10, itemStyle: { color: cssVar('--income') || '#18a058', borderRadius: [3, 3, 0, 0] } },
        { name: '支出', type: 'bar', data: exp, barMaxWidth: 10, itemStyle: { color: cssVar('--expense') || '#e5484d', borderRadius: [3, 3, 0, 0] } },
      ],
    });
    S.charts.push(chart);
  });
}

function bindAnalysisPage() {
  $('#analysis-prev')?.addEventListener('click', () => { S.analysis.month = shiftMonth(S.analysis.month, -1); renderAll(true); });
  $('#analysis-next')?.addEventListener('click', () => { S.analysis.month = shiftMonth(S.analysis.month, 1); renderAll(true); });
  $('#analysis-current')?.addEventListener('click', () => { S.analysis.month = currentMonth(); renderAll(true); });
  $('#analysis-year-prev')?.addEventListener('click', () => { S.analysis.year -= 1; renderAll(true); });
  $('#analysis-year-next')?.addEventListener('click', () => { S.analysis.year += 1; renderAll(true); });
  $$('[data-open-cal-day]').forEach((b) => b.addEventListener('click', () => {
    const ds = b.dataset.openCalDay;
    openCalendar(ds.slice(0, 7), ds);
  }));
  renderAnalysisCharts();
}

/* ==================== 日历账单页 ==================== */

const LUNAR_DAY_NAMES = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十', '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
const LUNAR_MONTH_NUM = { '正月': 1, '一月': 1, '二月': 2, '三月': 3, '四月': 4, '五月': 5, '六月': 6, '七月': 7, '八月': 8, '九月': 9, '十月': 10, '冬月': 11, '十一月': 11, '腊月': 12, '十二月': 12 };
const SOLAR_FESTIVALS = {
  '1-1': '元旦', '2-14': '情人节', '3-8': '妇女节', '3-12': '植树节',
  '5-1': '劳动节', '5-4': '青年节', '6-1': '儿童节', '7-1': '建党节',
  '8-1': '建军节', '9-10': '教师节', '10-1': '国庆节', '12-24': '平安夜', '12-25': '圣诞节',
};
const LUNAR_FESTIVALS = {
  '1-1': '春节', '1-15': '元宵', '2-2': '龙抬头', '5-5': '端午',
  '7-7': '七夕', '7-15': '中元', '8-15': '中秋', '9-9': '重阳', '12-8': '腊八', '12-23': '小年',
};
const SOLAR_TERM_C = [
  [5.4055, 20.12], [3.87, 18.73], [5.63, 20.646], [4.81, 20.1],
  [5.52, 21.04], [5.678, 21.37], [7.108, 22.83], [7.5, 23.13],
  [7.646, 23.042], [8.318, 23.438], [7.438, 22.36], [7.18, 21.94],
];
const SOLAR_TERM_NAMES = [
  ['小寒', '大寒'], ['立春', '雨水'], ['惊蛰', '春分'], ['清明', '谷雨'],
  ['立夏', '小满'], ['芒种', '夏至'], ['小暑', '大暑'], ['立秋', '处暑'],
  ['白露', '秋分'], ['寒露', '霜降'], ['立冬', '小雪'], ['大雪', '冬至'],
];

function lunarInfoForDate(y, mo, da) {
  try {
    const dt = new Date(y, mo - 1, da, 12);
    const parts = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric' }).formatToParts(dt);
    const monthStr = (parts.find((p) => p.type === 'month')?.value || '').trim();
    const dayNum = parseInt(parts.find((p) => p.type === 'day')?.value || '0', 10);
    const leap = monthStr.includes('闰');
    const clean = monthStr.replace('闰', '');
    const monthNum = LUNAR_MONTH_NUM[clean] || parseInt(clean.replace(/[^\d]/g, ''), 10) || 0;
    if (!monthNum || !dayNum) return null;
    return { month: monthNum, day: dayNum, leap, dayName: LUNAR_DAY_NAMES[dayNum - 1] || '' };
  } catch {
    return null;
  }
}

function solarTermName(y, mo, da) {
  const Y = y % 100;
  const cs = SOLAR_TERM_C[mo - 1];
  if (!cs) return '';
  const leapCount = Math.floor(Y / 4);
  for (let i = 0; i < 2; i++) {
    const day = Math.floor(Y * 0.2422 + cs[i]) - leapCount;
    if (day === da) return SOLAR_TERM_NAMES[mo - 1][i];
  }
  return '';
}

function calendarLabelForDate(y, mo, da) {
  const sf = SOLAR_FESTIVALS[`${mo}-${da}`];
  if (sf) return sf;
  const lunar = lunarInfoForDate(y, mo, da);
  if (lunar) {
    if (!lunar.leap && lunar.month === 12 && lunar.day >= 29) {
      const next = new Date(y, mo - 1, da + 1, 12);
      const nl = lunarInfoForDate(next.getFullYear(), next.getMonth() + 1, next.getDate());
      if (nl && nl.month === 1 && nl.day === 1) return '除夕';
    }
    if (!lunar.leap) {
      const lf = LUNAR_FESTIVALS[`${lunar.month}-${lunar.day}`];
      if (lf) return lf;
    }
  }
  const term = solarTermName(y, mo, da);
  if (term) return term;
  return lunar?.dayName || '';
}

function renderCalendarPage() {
  const ym = S.calendar.month;
  const y = Number(ym.slice(0, 4));
  const mo = Number(ym.slice(5, 7));
  const sum = monthSummary(ym);
  const today = nowLocalDateTime().slice(0, 10);
  let selected = S.calendar.day;
  if (!selected || !selected.startsWith(ym + '-')) {
    selected = ym === currentMonth() ? today : `${ym}-01`;
    S.calendar.day = selected;
  }
  const dayMap = new Map();
  for (const t of activeTxs()) {
    if (!t.time.startsWith(ym + '-')) continue;
    const ds = t.time.slice(0, 10);
    if (!dayMap.has(ds)) dayMap.set(ds, { expense: 0, income: 0, transfer: 0, hasExp: false, hasInc: false, hasTra: false });
    const o = dayMap.get(ds);
    o[t.type] += t.amount_cents;
    if (t.type === 'expense') o.hasExp = true;
    else if (t.type === 'income') o.hasInc = true;
    else if (t.type === 'transfer') o.hasTra = true;
  }
  const firstDow = new Date(y, mo - 1, 1).getDay();
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const dt = new Date(y, mo - 1, 1 - firstDow + i);
    const cy = dt.getFullYear(), cmo = dt.getMonth() + 1, cda = dt.getDate();
    const ds = `${cy}-${pad2(cmo)}-${pad2(cda)}`;
    const inMonth = cy === y && cmo === mo;
    const o = inMonth ? dayMap.get(ds) : null;
    const label = calendarLabelForDate(cy, cmo, cda);
    const dots = o ? [
      o.hasExp ? '<i class="cal-dot exp"></i>' : '',
      o.hasInc ? '<i class="cal-dot inc"></i>' : '',
      o.hasTra ? '<i class="cal-dot tra"></i>' : '',
    ].join('') : '';
    if (inMonth) {
      cells.push(`<button type="button" class="cal-cell${ds === selected ? ' selected' : ''}${ds === today ? ' today' : ''}" data-cal-day="${ds}">
        <span class="cal-num">${cda}</span>
        <span class="cal-label">${escapeHtml(label)}</span>
        <span class="cal-dots">${dots}</span>
      </button>`);
    } else {
      cells.push(`<div class="cal-cell out" aria-hidden="true">
        <span class="cal-num">${cda}</span>
        <span class="cal-label">${escapeHtml(label)}</span>
        <span class="cal-dots"></span>
      </div>`);
    }
  }
  const dayTxs = activeTxs().filter((t) => t.time.startsWith(selected))
    .sort((a, b) => (a.time < b.time ? 1 : -1));
  const dayExp = dayTxs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount_cents, 0);
  const dayInc = dayTxs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount_cents, 0);
  const dayTra = dayTxs.filter((t) => t.type === 'transfer').reduce((s, t) => s + t.amount_cents, 0);
  const daySumHtml = [
    dayExp ? `<span class="expense-text">支出 <b>${fmtYuan(dayExp)}</b></span>` : '',
    dayInc ? `<span class="income-text">收入 <b>${fmtYuan(dayInc)}</b></span>` : '',
    dayTra ? `<span class="transfer-text">转账 <b>${fmtYuan(dayTra)}</b></span>` : '',
  ].filter(Boolean).join('');
  return `<div class="cal-page-head">
    <button type="button" class="btn icon-only back-btn" id="cal-back" aria-label="返回">‹</button>
    <div class="cal-title">日历账单</div>
    <div class="month-switch">
      <button type="button" class="btn icon-only" id="cal-prev" aria-label="上个月">‹</button>
      <div class="month-title">${ym.slice(0, 4)}年${Number(ym.slice(5, 7))}月</div>
      <button type="button" class="btn icon-only" id="cal-next" aria-label="下个月">›</button>
    </div>
  </div>
  ${ym !== currentMonth() ? '<div class="row mt-8" style="margin-top:-4px"><button type="button" class="btn-link" id="cal-today">回到今天</button></div>' : ''}
  <div class="card cal-summary mt-12">
    <div class="cal-balance"><span>结余</span><b class="${sum.net >= 0 ? 'income-text' : 'expense-text'}">${sum.net >= 0 ? '' : '-'}¥${fmtNumber(Math.abs(sum.net))}</b></div>
    <div class="cal-totals">
      <span>支出 <b class="expense-text">¥${fmtNumber(sum.expense)}</b></span>
      <span>收入 <b class="income-text">¥${fmtNumber(sum.income)}</b></span>
      ${sum.transfer > 0 ? `<span>转账 <b class="transfer-text">¥${fmtNumber(sum.transfer)}</b></span>` : ''}
    </div>
  </div>
  <div class="card cal-card mt-12">
    <div class="cal-weekdays">${['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map((w) => `<span>${w}</span>`).join('')}</div>
    <div class="cal-grid">${cells.join('')}</div>
    <div class="cal-legend">
      <span><i class="cal-dot exp"></i>支出</span>
      <span><i class="cal-dot inc"></i>收入</span>
      <span><i class="cal-dot tra"></i>转账</span>
    </div>
  </div>
  <div class="section-row mt-12">
    <div class="section-title">${escapeHtml(selected.slice(5))} ${weekdayCn(selected)}</div>
    <div class="day-sum-inline">${daySumHtml || '<span class="muted">当天没有收支</span>'}</div>
  </div>
  ${dayTxs.length ? `<div class="card flush mt-8">${dayTxs.map((t) => homeTxRowHtml(t)).join('')}</div>` : '<div class="empty card mt-8"><div class="empty-title">这一天没有记账</div><div class="empty-sub">点别的日期看看</div></div>'}`;
}

function bindCalendarPage() {
  const prevCalMonth = (delta) => {
    const next = shiftMonth(S.calendar.month, delta);
    const curDay = Number(S.calendar.day.slice(8, 10)) || 1;
    const dim = daysInMonth(next);
    let dayNum = Math.min(dim, curDay);
    if (next === currentMonth()) dayNum = new Date().getDate();
    S.calendar.month = next;
    S.calendar.day = `${next}-${pad2(dayNum)}`;
    renderAll(true);
  };
  $('#cal-prev')?.addEventListener('click', () => prevCalMonth(-1));
  $('#cal-next')?.addEventListener('click', () => prevCalMonth(1));
  $('#cal-today')?.addEventListener('click', () => {
    const m = currentMonth();
    S.calendar.month = m;
    S.calendar.day = nowLocalDateTime().slice(0, 10);
    renderAll(true);
  });
  $('#cal-back')?.addEventListener('click', () => switchTab(S.calendar.returnTab || (S.desktop ? 'home' : 'home')));
  $$('[data-cal-day]').forEach((b) => b.addEventListener('click', () => {
    S.calendar.day = b.dataset.calDay;
    renderAll(true);
  }));
}

function renderSettingsPage() {
  const meta = S.snapshot.meta || {};
  const lastSync = meta.last_sync_at || '';
  const conflicts = S.snapshot.conflicts?.length || 0;
  const url = meta.webdav_url || DEFAULT_DAV;
  const user = meta.webdav_user || '';
  const activeTxCount = activeTxs().length;
  const budget = getBudget(currentMonth());
  const fxRule = getFxRule();

  return `<div class="settings-stack">
    <div class="page-head"><div><div class="page-title">我的</div>
      <div class="page-sub">${S.desktop ? '只读看板设置：拉取云端数据、主题与版本' : '主题、同步、备份与账本信息'}</div></div></div>

    ${S.desktop ? `<div class="card readonly-note">
      <div class="readonly-title">电脑端是只读看板</div>
      <div class="readonly-sub">只读看板：仅从坚果云拉取展示，记账和修改请在安卓端完成。</div>
    </div>` : ''}

    <div class="group-label">${S.desktop ? '云端数据（只读拉取）' : '数据'}</div>

    <div class="card settings-card" id="settings-sync-card">
      <div class="settings-head"><div class="settings-title">${S.desktop ? '坚果云拉取（WebDAV）' : '坚果云同步（WebDAV）'}</div>${S.desktop ? '<span class="readonly-badge">只读</span>' : ''}</div>
      <div class="settings-body">
        <div class="form-grid">
          <div class="field full"><label for="set-url">WebDAV 地址</label>
            <input class="input" id="set-url" type="url" autocomplete="off" placeholder="${DEFAULT_DAV}" value="${escapeHtml(url)}">
            <div class="hint">固定地址 ${DEFAULT_DAV}；请先在坚果云根目录手动新建「简账」文件夹，应用不会自动创建。</div></div>
          <div class="field full"><label for="set-user">坚果云账号（登录邮箱）</label>
            <input class="input" id="set-user" type="email" autocomplete="username" placeholder="name@example.com" value="${escapeHtml(user)}"></div>
          <div class="field"><label for="set-pass">应用密码</label>
            <input class="input" id="set-pass" type="password" autocomplete="new-password" placeholder="${S.secretFlags.hasPass ? '已保存在系统凭据库，留空表示不改' : '坚果云网页端生成的“应用密码”'}"></div>
          <div class="field"><label for="set-syncpass">同步口令</label>
            <input class="input" id="set-syncpass" type="password" autocomplete="new-password" placeholder="${S.secretFlags.hasSyncPass ? '已保存，留空表示不改' : '至少 6 位'}"></div>
        </div>
        <div class="tiny muted">应用密码不是登录密码，请在坚果云「安全选项 → 第三方应用管理」生成；密码保存在系统凭据库，不写入账本和备份。</div>
        <div class="field full">
          <label for="set-sync-interval">定时${S.desktop ? '拉取' : '同步'}</label>
          <select class="input" id="set-sync-interval">
            ${SYNC_INTERVAL_OPTIONS.map((o) => `<option value="${o.value}" ${getSyncIntervalMin() === o.value ? 'selected' : ''}>${o.label}</option>`).join('')}
          </select>
          <div class="hint" id="sync-schedule-hint">默认关闭；开启后仅在应用运行时按间隔自动${S.desktop ? '拉取' : '同步'}，退出后不运行。</div>
        </div>
        <div class="sync-state-line"><span id="sync-last">${S.desktop ? '上次拉取' : '上次同步'}：${lastSync ? escapeHtml(formatSyncTime(lastSync)) : (S.desktop ? '尚未拉取' : '尚未同步')}</span><span id="sync-state-mode">${syncScheduleText()}</span></div>
        <div class="row wrap">
          <button type="button" class="btn soft" id="sync-save">保存设置</button>
          <button type="button" class="btn" id="sync-test">测试连接</button>
          <button type="button" class="btn primary" id="sync-run" ${S.syncing ? 'disabled' : ''}>${S.syncing ? (S.desktop ? '拉取中…' : '同步中…') : (S.desktop ? '拉取云端数据' : '立即同步')}</button>
        </div>
        ${!S.desktop && conflicts > 0 ? `<button type="button" class="btn danger block" id="open-conflicts">处理 ${conflicts} 条同步冲突</button>` : ''}
      </div>
    </div>

    ${S.desktop ? '' : `<div class="card settings-card">
      <div class="settings-head"><div class="settings-title">备份与迁移</div></div>
      <div class="settings-body">
        <div class="tiny muted">当前：${S.snapshot.accounts.filter((a) => !a.deleted_at).length} 个账户 · ${S.snapshot.categories.filter((c) => !c.deleted_at).length} 个分类 · ${activeTxCount} 笔流水；导出保存到“下载/简账”。</div>
        <div class="row wrap">
          <button type="button" class="btn" id="backup-export">导出加密备份</button>
          <button type="button" class="btn" id="backup-restore">恢复备份</button>
          <button type="button" class="btn soft" id="csv-export">导出 CSV</button>
          <button type="button" class="btn primary" id="csv-import">导入 CSV / 旧账</button>
        </div>
        <div class="tiny muted">备份需同一同步口令；CSV 为明文，请自行保管。同步前自动保留最近 20 份本地备份。</div>
      </div>
    </div>`}

    ${S.desktop ? '' : `<div class="group-label">管理</div>
    <div class="card settings-card">
      <div class="settings-body settings-menu">
        <button type="button" class="setting-row" data-go-assets>
          <span class="setting-row-main"><b>账户管理</b><small>新增账户、改名字、换图标或停用</small></span>
          <span class="setting-row-val">去管理 ›</span>
        </button>
        <button type="button" class="setting-row" data-go-assets-cats>
          <span class="setting-row-main"><b>分类管理</b><small>支出和收入的分类、图标与停用</small></span>
          <span class="setting-row-val">去管理 ›</span>
        </button>
        <button type="button" class="setting-row" data-open-budget>
          <span class="setting-row-main"><b>本月预算</b><small>${budget ? '已设置，点击修改' : '点击设置'}</small></span>
          <span class="setting-row-val">${budget ? fmtYuan(budget.total_cents) : '未设置'} ›</span>
        </button>
        <button type="button" class="setting-row" data-open-fx-egg>
          <span class="setting-row-main"><b>外币换算彩蛋</b><small>${fxRule ? `当前：${escapeHtml(fxRule.text)}` : '点击设置（如 1美元=7.2）'}</small></span>
          <span class="setting-row-val">${fxRule ? '已开启' : '未开启'} ›</span>
        </button>
      </div>
    </div>`}

    <div class="group-label">外观</div>
    <div class="card settings-card">
      <div class="settings-head"><div class="settings-title">外观主题</div></div>
      <div class="settings-body">
        <div class="theme-cards" id="theme-cards">
          ${THEME_ORDER.map((k) => themeCardHtml(k)).join('')}
        </div>
        <div class="tiny muted" id="theme-current-hint" style="margin-top:8px;">当前显示：${escapeHtml(themeLabelOfResolved())}。点选立即生效并记住。</div>
      </div>
    </div>

    <div class="group-label">关于</div>
    <div class="card settings-card">
      <div class="settings-head"><div class="settings-title">数据与关于</div></div>
      <div class="settings-body">
        <dl class="info-list">
          <dt>版本</dt><dd>简账 ${escapeHtml(S.info?.version || '2027.1.2')}</dd>
          <dt>平台</dt><dd>${S.desktop ? 'Windows 只读看板（只拉取展示，不能改写或上传；记账与修改在安卓端）' : '安卓主端'}</dd>
          <dt>账本存储</dt><dd>本地 SQLite 数据库${S.desktop ? '（只读镜像）' : '（应用私有目录）'}</dd>
          <dt>数据目录</dt><dd>${escapeHtml(S.info?.data_dir || '')}</dd>
        </dl>
        ${S.desktop ? '<button type="button" class="btn small" id="open-data-dir">打开数据目录</button>' : ''}
        <div class="tiny muted">简账只把数据存在本机和你的坚果云目录中，没有账号系统、广告或第三方统计。</div>
      </div>
    </div>
  </div>`;
}

function bindSettingsPage() {
  const activeTheme = normalizeThemePref(S.themePref);
  $$('.theme-card').forEach((x) => {
    const on = x.dataset.actionTheme === activeTheme;
    x.classList.toggle('sel', on);
    x.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  $$('[data-action-theme]').forEach((b) => b.addEventListener('click', () => {
    applyThemePref(b.dataset.actionTheme, true);
    $$('.theme-card').forEach((x) => {
      const on = x === b;
      x.classList.toggle('sel', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const hint = $('#theme-current-hint');
    if (hint) hint.textContent = `当前显示：${themeLabelOfResolved()}。点选立即生效并记住。`;
  }));
  $('#sync-save')?.addEventListener('click', async () => {
    try { await persistSyncSettings(false); toast('同步设置已保存'); } catch (e) { toast(e.message || String(e), 'error'); }
  });
  $('#set-sync-interval')?.addEventListener('change', (e) => {
    const mins = Number(e.target.value) || 0;
    setSyncIntervalMin(mins);
    setupSyncTimer(true);
    const modeEl = $('#sync-state-mode');
    if (modeEl) modeEl.textContent = syncScheduleText();
    toast(mins ? `已开启定时${S.desktop ? '拉取' : '同步'}：${syncIntervalLabel(mins)}` : `已改为手动${S.desktop ? '拉取' : '同步'}`);
  });
  $('#sync-test')?.addEventListener('click', async () => {
    const btn = $('#sync-test');
    btn.disabled = true;
    try {
      const cfg = await persistSyncSettings(true);
      const pass = cfg.password || await secretGet('webdav_pass');
      if (!pass) throw new Error('请填写坚果云应用密码');
      const msg = await invoke('webdav_test', { baseUrl: cfg.url, user: cfg.user, password: pass });
      toast(msg || '连接成功');
    } catch (e) { toast('连接失败：' + (e?.message || e), 'error'); }
    btn.disabled = false;
  });
  $('#sync-run')?.addEventListener('click', async () => {
    try { await persistSyncSettings(true); } catch (e) { toast(e.message || String(e), 'error'); return; }
    await runSync({ auto: false });
  });
  $('#open-conflicts')?.addEventListener('click', openConflictModal);
  $('#backup-export')?.addEventListener('click', exportBackupFlow);
  $('#backup-restore')?.addEventListener('click', restoreBackupFlow);
  $('#csv-export')?.addEventListener('click', exportCsvFlow);
  $('#csv-import')?.addEventListener('click', importCsvFlow);
  $('[data-go-assets]')?.addEventListener('click', () => switchTab('assets'));
  $('[data-go-assets-cats]')?.addEventListener('click', () => {
    switchTab('assets');
    setTimeout(() => { const el2 = $('#assets-cat-card'); if (el2) el2.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
  });
  $('[data-open-budget]')?.addEventListener('click', () => openBudgetModal(currentMonth()));
  $('[data-open-fx-egg]')?.addEventListener('click', openFxEggModal);
  $('#open-data-dir')?.addEventListener('click', async () => {
    try { await invoke('open_data_dir'); } catch (e) { toast('打开数据目录失败：' + (e?.message || e), 'error'); }
  });
}

async function persistSyncSettings(requireFields) {
  const urlEl = $('#set-url'), userEl = $('#set-user'), passEl = $('#set-pass'), syncEl = $('#set-syncpass');
  if (!urlEl || !userEl || !passEl || !syncEl) throw new Error('设置页没有打开');
  let url = urlEl.value.trim();
  const user = userEl.value.trim();
  if (!url) url = DEFAULT_DAV;
  if (requireFields) {
    if (!/^https?:\/\//i.test(url)) throw new Error('WebDAV 地址需要以 https:// 开头');
    if (!user) throw new Error('请填写坚果云账号（登录邮箱）');
  }
  let snap = S.snapshot;
  if ((S.snapshot.meta?.webdav_url || '') !== url) snap = await invoke('meta_set', { key: 'webdav_url', value: url });
  if ((S.snapshot.meta?.webdav_user || '') !== user) snap = await invoke('meta_set', { key: 'webdav_user', value: user });
  const pass = passEl.value.trim();
  const syncPass = syncEl.value.trim();
  if (pass) {
    await secretSet('webdav_pass', pass);
    S.secretFlags.hasPass = true;
    passEl.value = '';
    passEl.placeholder = '已保存在系统凭据库，留空表示不改';
  }
  if (syncPass) {
    if (syncPass.length < 6) throw new Error('同步口令至少 6 位');
    await secretSet('sync_pass', syncPass);
    S.secretFlags.hasSyncPass = true;
    syncEl.value = '';
    syncEl.placeholder = '已保存，留空表示不改';
  }
  S.snapshot = snap || S.snapshot;
  const storedPass = pass || (await secretGet('webdav_pass'));
  return { url, user, password: storedPass, storedSyncPass: syncPass || await secretGet('sync_pass') };
}

function getSyncIntervalMin() {
  let raw = 0;
  try { raw = Number(localStorage.getItem('jiancai.syncIntervalMin') || '0'); } catch { /* 忽略 */ }
  return SYNC_INTERVAL_OPTIONS.some((o) => o.value === raw) ? raw : 0;
}

function setSyncIntervalMin(mins) {
  try { localStorage.setItem('jiancai.syncIntervalMin', String(mins)); } catch { /* 忽略 */ }
}

function syncIntervalLabel(mins) {
  return (SYNC_INTERVAL_OPTIONS.find((o) => o.value === mins) || SYNC_INTERVAL_OPTIONS[0]).label;
}

function syncScheduleText() {
  const mins = getSyncIntervalMin();
  if (S.syncing) return S.desktop ? '正在拉取…' : '正在同步…';
  if (mins) return `${S.desktop ? '定时拉取' : '定时同步'}：${syncIntervalLabel(mins)}（应用开着时）`;
  return S.desktop ? '手动拉取（默认）' : '手动同步（默认）';
}

function setupSyncTimer(reset) {
  if (S.syncTimer) { clearInterval(S.syncTimer); S.syncTimer = null; }
  const mins = getSyncIntervalMin();
  if (!mins) { S.nextSyncAt = 0; return; }
  if (reset || !S.nextSyncAt) S.nextSyncAt = Date.now() + mins * 60000;
  S.syncTimer = setInterval(maybeRunScheduledSync, 10000);
}

function maybeRunScheduledSync() {
  const mins = getSyncIntervalMin();
  if (!mins) return;
  if (!S.nextSyncAt) { S.nextSyncAt = Date.now() + mins * 60000; return; }
  if (Date.now() < S.nextSyncAt) return;
  S.nextSyncAt = Date.now() + mins * 60000;
  if (!S.syncing) autoSyncIfConfigured();
}

async function autoSyncIfConfigured() {
  if (S.syncing) return;
  const url = S.snapshot?.meta?.webdav_url || '';
  const user = S.snapshot?.meta?.webdav_user || '';
  if (!url || !user) return;
  const [pass, sp] = await Promise.all([secretGet('webdav_pass'), secretGet('sync_pass')]);
  if (!pass || !sp) return;
  await runSync({ auto: true });
}

async function runSync({ auto }) {
  if (S.syncing) return false;
  let url, user, pass, passphrase;
  if (auto) {
    url = S.snapshot?.meta?.webdav_url || '';
    user = S.snapshot?.meta?.webdav_user || '';
    pass = await secretGet('webdav_pass');
    passphrase = await secretGet('sync_pass');
    if (!url || !user || !pass || !passphrase) return false;
  } else {
    const urlEl = $('#set-url'), userEl = $('#set-user'), passEl = $('#set-pass'), syncEl = $('#set-syncpass');
    if (!urlEl || !userEl) { toast('请先打开设置页', 'error'); return false; }
    url = urlEl.value.trim() || DEFAULT_DAV;
    user = userEl.value.trim();
    if (!user) { toast('请填写坚果云账号（登录邮箱）', 'error'); return false; }
    pass = passEl.value.trim() || await secretGet('webdav_pass');
    passphrase = syncEl.value.trim() || await secretGet('sync_pass');
    if (!pass) { toast('请填写坚果云应用密码', 'error'); return false; }
    if (!passphrase) { toast('请设置同步口令（至少 6 位）', 'error'); return false; }
    if (syncEl.value.trim() && syncEl.value.trim().length < 6) { toast('同步口令至少 6 位', 'error'); return false; }
  }
  S.syncing = true;
  updateHeader();
  const runBtn = $('#sync-run');
  if (runBtn) { runBtn.disabled = true; runBtn.textContent = S.desktop ? '拉取中…' : '同步中…'; }
  try {
    const outcome = await invoke('sync_now', { baseUrl: url, user, password: pass, passphrase });
    S.snapshot = await invoke('ledger_load');
    S.syncing = false;
    if (S.tab === 'record' && auto) {
      // 自动同步完成时不要打断正在记账的键盘和输入，只刷新状态和预算
      updateHeader();
      const slot = $('#rec-budget-slot');
      if (slot) slot.innerHTML = recordBudgetLineHtml();
    } else {
      renderAll(true);
    }
    const cf = S.desktop ? 0 : (outcome.conflicts_added || 0);
    toast(cf > 0 ? `同步完成，发现 ${cf} 条冲突，已在顶部提示` : (outcome.message || (S.desktop ? '已拉取云端账本' : '同步完成')));
    return true;
  } catch (e) {
    S.syncing = false;
    updateHeader();
    if (runBtn) { runBtn.disabled = false; runBtn.textContent = S.desktop ? '拉取云端数据' : '立即同步'; }
    const autoLabel = S.desktop ? '自动拉取失败' : '自动同步失败';
    toast(`${auto ? autoLabel : (S.desktop ? '拉取失败' : '同步失败')}：${e?.message || e}`, 'error');
    return false;
  } finally {
    const mins = getSyncIntervalMin();
    if (mins) S.nextSyncAt = Date.now() + mins * 60000;
  }
}

// ---------- 备份 / CSV（仅安卓主端；Windows 只读看板禁止导入、导出、恢复与上传） ----------

async function exportBackupFlow() {
  if (S.desktop) { toast('电脑端是只读看板，不能备份或改写数据', 'error'); return; }
  const passphrase = await secretGet('sync_pass');
  if (!passphrase) { toast('请先在上方设置同步口令，备份文件会用这个口令加密', 'error'); return; }
  try {
    const res = await invoke('backup_create', { passphrase });
    const saved = await saveTextFile(res.file_name, 'text/plain', res.content);
    toast(`已导出加密备份：${saved}`);
  } catch (e) { toast('导出备份失败：' + (e?.message || e), 'error'); }
}

async function restoreBackupFlow() {
  if (S.desktop) { toast('电脑端是只读看板，不能恢复或改写数据', 'error'); return; }
  const picked = await pickTextFile();
  if (!picked.ok) { if (!picked.cancelled) toast(picked.error || '选择文件失败', 'error'); return; }
  const passphrase = await promptDialog('恢复备份', '恢复会替换当前账本，建议先导出备份。', { placeholder: '同步口令', type: 'password', confirmText: '解密并恢复' });
  if (passphrase === null) return;
  try {
    const snap = await invoke('backup_restore', { content: picked.content, passphrase });
    S.snapshot = snap;
    applyThemePref(S.snapshot.meta?.ui_theme || S.themePref, false);
    toast('备份恢复完成');
    renderAll(true);
  } catch (e) { toast(e?.message || '恢复失败', 'error'); }
}

async function exportCsvFlow() {
  if (S.desktop) { toast('电脑端是只读看板，不能导出或改写数据', 'error'); return; }
  try {
    const csv = await invoke('ledger_export_csv');
    const saved = await saveTextFile(`简账_流水_${fileStamp()}.csv`, 'text/csv', csv);
    toast(`已导出 CSV：${saved}`);
  } catch (e) { toast('导出 CSV 失败：' + (e?.message || e), 'error'); }
}

async function importCsvFlow() {
  if (S.desktop) { toast('电脑端是只读看板，不能导入或改写数据', 'error'); return; }
  const picked = await pickTextFile();
  if (!picked.ok) { if (!picked.cancelled) toast(picked.error || '选择文件失败', 'error'); return; }
  if (!picked.content.trim()) { toast('文件是空的', 'error'); return; }
  const hasData = activeTxs().length > 0;
  const body = `<div style="font-size:14px;line-height:1.7">
      已选择文件：<b>${escapeHtml(picked.name)}</b>
      <div class="tiny muted mt-8">支持旧版简财 / 一鱼记账和简账的 CSV（需含日期、类型、金额、账户）；“余额变更”记为账户期初余额。</div>
      <div class="tiny muted mt-8">${hasData ? '合并导入：追加到现有账本；清空导入：删除当前全部数据。' : '直接导入即可。'}</div>
    </div>`;
  const foot = `<button type="button" class="btn ghost" data-modal-close>取消</button>
    <button type="button" class="btn ${hasData ? '' : 'primary'}" id="imp-merge">合并导入</button>
    ${hasData ? '<button type="button" class="btn danger" id="imp-replace">清空后导入</button>' : ''}`;
  const modal = openModal(modalShell('导入 CSV 账本', body, foot));
  $('#imp-merge', modal).addEventListener('click', () => doCsvImport(picked.content, false));
  $('#imp-replace', modal)?.addEventListener('click', async () => {
    const ok = await confirmDialog('清空现有账本后导入？', '当前所有数据都会被删除，只保留刚选的 CSV 内容，且不能撤销。建议先导出加密备份。', { confirmText: '清空并导入', danger: true });
    if (ok) doCsvImport(picked.content, true);
  });
}

async function doCsvImport(text, replaceExisting) {
  if (S.desktop) { toast('电脑端是只读看板，不能导入数据', 'error'); return; }
  const modal = $('#modal-root .modal');
  const btns = modal ? $$('button', modal) : [];
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await invoke('ledger_import_csv', { text, replaceExisting });
    S.snapshot = res.snapshot;
    showImportResult(res.summary);
    renderAll(true);
  } catch (e) {
    btns.forEach((b) => { b.disabled = false; });
    toast('导入失败：' + (e?.message || e), 'error');
  }
}

function showImportResult(s) {
  const body = `<div class="import-summary">
    <div>共读取 <b>${s.total_rows}</b> 行，导入 <b>${s.imported}</b> 笔流水${s.balance_count ? `，期初余额 ${s.balance_count} 笔` : ''}。</div>
    <div class="mt-8">支出：<b class="expense-text">${fmtYuan(s.expense_cents)}</b>（${s.expense_count} 笔）<br>收入：<b class="income-text">${fmtYuan(s.income_cents)}</b>（${s.income_count} 笔）${s.transfer_count ? `<br>转账：${s.transfer_count} 笔` : ''}</div>
    <div class="mt-8">新建账户 ${s.accounts_created} 个，新建分类 ${s.categories_created} 个。<br>导入后账本净资产：<span class="big">${fmtYuan(s.ending_balance_cents)}</span></div>
  </div>
  <div class="tiny muted mt-8">如金额或笔数不对，可用备份恢复或重新导入。</div>`;
  openModal(modalShell('导入完成', body, '<button type="button" class="btn primary" data-modal-close>完成</button>'));
  if (S.tab !== 'home') { /* 留在当前页，顶部数据已更新 */ }
}

// 启动
boot();