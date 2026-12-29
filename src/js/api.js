// 与 Tauri 后端和安卓原生桥的调用封装

export function hasTauri() {
  return !!(window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function');
}

export async function invoke(cmd, args = {}) {
  if (!hasTauri()) throw new Error('请在简账应用内使用');
  return window.__TAURI__.core.invoke(cmd, args);
}

export function androidBridge() {
  return window.JiancaiAndroid && typeof window.JiancaiAndroid === 'object' ? window.JiancaiAndroid : null;
}

function parseBridge(res) {
  const s = String(res ?? '');
  if (s === 'OK') return '';
  if (s.startsWith('OK|')) return s.slice(3);
  if (s.startsWith('ERR|')) throw new Error(s.slice(4));
  throw new Error('系统接口返回异常');
}

// ---------- 系统凭据库 ----------
export async function secretGet(key) {
  const bridge = androidBridge();
  if (bridge && typeof bridge.secureGet === 'function') {
    try { return parseBridge(bridge.secureGet(key)); }
    catch (e) { if (String(e.message || '').includes('未找到')) return ''; throw e; }
  }
  try { return await invoke('secret_get', { key }); }
  catch (e) { return ''; }
}

export async function secretSet(key, value) {
  const bridge = androidBridge();
  if (bridge && typeof bridge.secureSet === 'function') {
    parseBridge(bridge.secureSet(key, value));
    return;
  }
  await invoke('secret_set', { key, value: value ?? '' });
}

export async function secretDelete(key) {
  const bridge = androidBridge();
  if (bridge && typeof bridge.secureRemove === 'function') {
    try { parseBridge(bridge.secureRemove(key)); } catch { /* 忽略 */ }
    return;
  }
  try { await invoke('secret_delete', { key }); } catch { /* 忽略 */ }
}

// ---------- 导出文件 ----------
export async function saveTextFile(fileName, mime, content) {
  const bridge = androidBridge();
  if (bridge && typeof bridge.saveTextFile === 'function') {
    const res = String(bridge.saveTextFile(fileName, mime || 'text/plain', content) ?? '');
    if (res.startsWith('OK|')) return res.slice(3);
    if (res.startsWith('ERR|')) throw new Error(res.slice(4));
    throw new Error('保存失败：手机没有返回结果');
  }
  return invoke('save_export_file', { fileName, content });
}

// ---------- 选择文本文件 ----------
let pendingPick = null;

function settlePick(result) {
  if (!pendingPick) return;
  const p = pendingPick;
  pendingPick = null;
  clearTimeout(p.timer);
  p.resolve(result);
}

// 安卓原生文件选择完成后由 Kotlin evaluateJavascript 调用
window.__jiancaiFilePicked = function (payload) {
  try {
    const obj = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (!obj || typeof obj !== 'object') return settlePick({ ok: false, error: '文件选择返回异常' });
    if (obj.cancelled) return settlePick({ ok: false, cancelled: true });
    if (!obj.ok) return settlePick({ ok: false, error: obj.error || '读取文件失败' });
    settlePick({ ok: true, name: obj.name || '未命名文件', content: String(obj.content ?? '') });
  } catch (e) {
    settlePick({ ok: false, error: '读取文件失败：' + (e.message || e) });
  }
};

export function pickTextFile() {
  const bridge = androidBridge();
  if (bridge && typeof bridge.pickTextFile === 'function') {
    return new Promise((resolve) => {
      if (pendingPick) settlePick({ ok: false, cancelled: true });
      const timer = setTimeout(() => settlePick({ ok: false, error: '选择文件超时，请重试' }), 5 * 60 * 1000);
      pendingPick = { resolve, timer };
      try { bridge.pickTextFile(); }
      catch (e) { settlePick({ ok: false, error: '打开文件选择器失败：' + (e.message || e) }); }
    });
  }
  return new Promise((resolve) => {
    const input = document.getElementById('file-input');
    if (!input) return resolve({ ok: false, error: '找不到文件选择框' });
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      input.value = '';
      input.onchange = null;
      input.oncancel = null;
      resolve(res);
    };
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return finish({ ok: false, cancelled: true });
      try {
        const text = await file.text();
        finish({ ok: true, name: file.name, content: text });
      } catch (e) {
        finish({ ok: false, error: '读取文件失败：' + (e.message || e) });
      }
    };
    input.oncancel = () => finish({ ok: false, cancelled: true });
    input.click();
  });
}

// ---------- 安卓主题状态栏 ----------
export function notifyNativeTheme(isDark) {
  const bridge = androidBridge();
  if (bridge && typeof bridge.setTheme === 'function') {
    try { bridge.setTheme(isDark ? 'dark' : 'light'); } catch { /* 忽略 */ }
  }
}