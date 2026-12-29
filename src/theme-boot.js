// 主题预加载：在样式加载前写入 data-theme，避免打开时闪白/闪黑
(function () {
  try {
    var VALID = ['white', 'yellow', 'green', 'chinared', 'purple', 'black', 'inkgreen'];
    var DARK = ['black', 'purple', 'inkgreen'];
    var pref = localStorage.getItem('jiancai.theme.v1') || 'follow';
    if (pref === 'light') pref = 'white';
    if (pref === 'dark') pref = 'black';
    if (pref !== 'follow' && VALID.indexOf(pref) < 0) pref = 'follow';
    var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    var resolved = pref === 'follow' ? (mq && mq.matches ? 'black' : 'white') : pref;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = pref;
    document.documentElement.style.colorScheme = DARK.indexOf(resolved) >= 0 ? 'dark' : 'light';
  } catch (e) {
    document.documentElement.dataset.theme = 'white';
  }
})();