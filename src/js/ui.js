// 轻提示、模态框与确认/输入对话框

import { escapeHtml } from './utils.js';

export function toast(message, type = '') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.textContent = String(message ?? '');
  root.appendChild(el);
  const remove = () => { if (el.parentNode === root) root.removeChild(el); };
  setTimeout(remove, type === 'error' ? 4200 : 2800);
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
  if (window.__jiancaiModalEsc) {
    window.removeEventListener('keydown', window.__jiancaiModalEsc);
    window.__jiancaiModalEsc = null;
  }
}

/**
 * 打开模态框。opts: { size:'wide'|'', locked:false, onClose:fn }
 * 返回 .modal 元素，内容由调用方通过 modalRoot 内查询绑定事件。
 */
export function openModal(innerHtml, opts = {}) {
  closeModal();
  const root = document.getElementById('modal-root');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal ${opts.size === 'wide' ? 'wide' : ''}" role="dialog" aria-modal="true">${innerHtml}</div>`;
  root.appendChild(wrap);
  const modal = wrap.querySelector('.modal');
  let closed = false;
  const doClose = () => {
    if (closed) return;
    closed = true;
    closeModal();
    if (typeof opts.onClose === 'function') opts.onClose();
  };
  wrap.addEventListener('mousedown', (e) => {
    if (e.target === wrap && !opts.locked) doClose();
  });
  modal.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', doClose));
  window.__jiancaiModalEsc = (e) => { if (e.key === 'Escape' && !opts.locked) doClose(); };
  window.addEventListener('keydown', window.__jiancaiModalEsc);
  modal._doClose = doClose;
  return modal;
}

export function modalShell(title, bodyHtml, footHtml = '', opts = {}) {
  return `
    <div class="modal-head">
      <div class="modal-title">${escapeHtml(title)}</div>
      <button type="button" class="modal-close" data-modal-close aria-label="关闭">×</button>
    </div>
    <div class="modal-body">${bodyHtml}</div>
    ${footHtml ? `<div class="modal-foot">${footHtml}</div>` : ''}
  `;
}

export function confirmDialog(title, message, { confirmText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    const root = document.getElementById('dialog-root');
    const wrap = document.createElement('div');
    wrap.className = 'dialog-backdrop';
    wrap.innerHTML = `
      <div class="dialog" role="alertdialog" aria-modal="true">
        <div class="dialog-head"><div class="dialog-title">${escapeHtml(title)}</div></div>
        <div class="dialog-body"><p>${escapeHtml(message)}</p></div>
        <div class="dialog-foot">
          <button type="button" class="btn ghost" data-act="cancel">${escapeHtml(cancelText)}</button>
          <button type="button" class="btn ${danger ? 'danger solid' : 'primary'}" data-act="ok">${escapeHtml(confirmText)}</button>
        </div>
      </div>`;
    root.appendChild(wrap);
    const done = (val) => {
      if (wrap.parentNode === root) root.removeChild(wrap);
      window.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(false); if (e.key === 'Enter') done(true); };
    window.addEventListener('keydown', onKey);
    wrap.querySelector('[data-act="cancel"]').addEventListener('click', () => done(false));
    wrap.querySelector('[data-act="ok"]').addEventListener('click', () => done(true));
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) done(false); });
    wrap.querySelector('[data-act="ok"]').focus();
  });
}

export function promptDialog(title, message, { placeholder = '', value = '', type = 'password', confirmText = '确定', cancelText = '取消', required = true } = {}) {
  return new Promise((resolve) => {
    const root = document.getElementById('dialog-root');
    const wrap = document.createElement('div');
    wrap.className = 'dialog-backdrop';
    wrap.innerHTML = `
      <div class="dialog" role="dialog" aria-modal="true">
        <div class="dialog-head"><div class="dialog-title">${escapeHtml(title)}</div></div>
        <div class="dialog-body">
          ${message ? `<p style="margin-bottom:10px">${escapeHtml(message)}</p>` : ''}
          <input class="input" id="prompt-input" type="${escapeHtml(type)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off">
          <div class="tiny muted" id="prompt-error" style="margin-top:6px;min-height:16px"></div>
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn ghost" data-act="cancel">${escapeHtml(cancelText)}</button>
          <button type="button" class="btn primary" data-act="ok">${escapeHtml(confirmText)}</button>
        </div>
      </div>`;
    root.appendChild(wrap);
    const input = wrap.querySelector('#prompt-input');
    const err = wrap.querySelector('#prompt-error');
    const done = (val) => {
      if (wrap.parentNode === root) root.removeChild(wrap);
      window.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const submit = () => {
      const v = input.value;
      if (required && !v.trim()) { err.textContent = '这里不能为空'; input.focus(); return; }
      done(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(null); if (e.key === 'Enter') submit(); };
    window.addEventListener('keydown', onKey);
    wrap.querySelector('[data-act="cancel"]').addEventListener('click', () => done(null));
    wrap.querySelector('[data-act="ok"]').addEventListener('click', submit);
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) done(null); });
    setTimeout(() => input.focus(), 10);
  });
}