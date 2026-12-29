// 通用格式化与纯函数工具

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function pad2(n) { return String(n).padStart(2, '0'); }

/** 元（字符串）转整数分；格式不对返回 null */
export function yuanToCents(raw, allowNegative = false) {
  let s = String(raw ?? '').trim().replace(/[,，¥￥\s]/g, '');
  if (!s) return null;
  let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  else if (s.startsWith('+')) s = s.slice(1);
  if (neg && !allowNegative) return null;
  const m = /^(\d+)(?:\.(\d{0,2}))?$/.exec(s) || /^()\.(\d{1,2})$/.exec(s);
  if (!m) return null;
  const yuan = parseInt(m[1] || '0', 10);
  const frac = (m[2] || '').padEnd(2, '0');
  const fen = parseInt(frac || '0', 10);
  if (!Number.isSafeInteger(yuan) || yuan > 999999999) return null;
  const cents = yuan * 100 + fen;
  return neg ? -cents : cents;
}

export function fmtNumber(cents) {
  const n = Math.round(Number(cents) || 0);
  const neg = n < 0;
  const s = String(Math.abs(n));
  const intPart = s.slice(0, -2).padStart(1, '0');
  const frac = s.slice(-2).padStart(2, '0');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}.${frac}`;
}

export function fmtYuan(cents, { symbol = true, signed = false } = {}) {
  const n = Math.round(Number(cents) || 0);
  const sign = signed ? (n > 0 ? '+' : n < 0 ? '-' : '') : '';
  return `${sign}${symbol ? '¥' : ''}${fmtNumber(Math.abs(n))}`;
}

export function nowLocalDateTime(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function currentMonth(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function monthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  if (!m) return ym || '';
  return `${m[1]}年${Number(m[2])}月`;
}

export function shiftMonth(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1 + delta, 1) : new Date();
  return currentMonth(d);
}

export function daysInMonth(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  if (!m) return 30;
  return new Date(Number(m[1]), Number(m[2]), 0).getDate();
}

export function weekdayCn(dateStr) {
  const parts = String(dateStr || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return '';
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  return '周' + ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
}

export function formatTimeShort(time) {
  const t = String(time || '');
  const date = t.slice(5, 10);
  const hm = t.slice(11, 16);
  const today = nowLocalDateTime().slice(0, 10);
  if (t.slice(0, 10) === today) return `今天 ${hm}`;
  const y = new Date();
  y.setDate(y.getDate() - 1);
  const ymd = `${y.getFullYear()}-${pad2(y.getMonth() + 1)}-${pad2(y.getDate())}`;
  if (t.slice(0, 10) === ymd) return `昨天 ${hm}`;
  return `${date} ${hm}`;
}

export function formatSyncTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fileStamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function safeColor(color, fallback = '#96682c') {
  return /^#[0-9a-fA-F]{6}$/.test(String(color || '')) || /^#[0-9a-fA-F]{3}$/.test(String(color || '')) ? color : fallback;
}

export function typeLabel(type) {
  return type === 'income' ? '收入' : type === 'transfer' ? '转账' : '支出';
}

export function accountKindLabel(kind) {
  return kind === 'cash' ? '现金' : kind === 'bank' ? '银行卡' : '网络账户';
}

/** 把任意内容限制长度，用于昵称/图标等 */
export function clipText(s, n) {
  const chars = Array.from(String(s ?? ''));
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
}

/** 简单防抖 */
export function debounce(fn, ms = 200) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}