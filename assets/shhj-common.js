/* shhj-common.js — 上海市生态环境局（沪环）两页共享逻辑
 * 主页（index.html）与页面 A（shhj_all.html）同源共用：
 *  - 文号前缀提取 docPrefix()（PREFIX_RE）
 *  - 日期解析/清洗/排序：parseDate / escapeHtml / cleanTitle / isRecent / dateSort
 * 页面相关（渲染/事件/滚动）留在各自页面，本文件不碰 DOM。
 */
(function () {
  'use strict';
  function docPrefix(item) {
    const ag = String((item && item.docAgency) || '').trim();
    let m = PREFIX_RE.exec(ag);
    if (m) return m[1];
    const no = String((item && item.docNo) || '').trim();
    m = PREFIX_RE.exec(no);
    if (m) return m[1];
    return '其他';
  }
  const PREFIX_RE = /(沪环[^\s〔\[\]()（）0-9]*)/;

  function parseDate(s) {
    const m = /^(\d{4})[-/ .](\d{1,2})[-/ .](\d{1,2})/.exec((s || '').trim());
    return m ? +new Date(+m[1], +m[2] - 1, +m[3]) : 0;
  }
  function escapeHtml(t) {
    return String(t == null ? '' : t).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  }
  // 标题去前缀：官方公文标题机构前缀很重（"上海市生态环境局关于…"），
  // 从「关于」处截断，让标题更短更聚焦（→"关于做好…工作的通知"）。
  // 【保护】书名号《》内部的「关于」属于文件名本身，不能当截断点，
  // 否则形如「…就《关于改革完善…的意见》答记者问」的标题会被截成"关于改革完善…的意见》答记者问"。
  function cleanTitle(raw) {
    const t = String(raw == null ? '' : raw).trim();
    if (!t) return t;
    // 书名号《》内部的「关于」属于文件名本身，遮蔽后再定位截断点（等长替换保持下标对齐）
    const masked = t.replace(/《[^》]*》/g, m => '　'.repeat(m.length));
    const idx = masked.indexOf('关于');
    if (idx <= 0) return t;                                  // 不含「关于」或已以「关于」开头
    const prefix = t.slice(0, idx);
    if (idx > 60) return t;                                  // 前缀过长 → 不是机构名前缀
    if (/[《》""''「」]/.test(prefix)) return t;         // 前缀内仍有书名号/引号 → 原样保留
    // 前缀须以机构名/文号收尾（"上海市生态环境局"、"…发展和改革委员[会]"、"沪环土〔2026〕12号 "）；
    // 否则说明「关于」是句子成分（"…负责人就《关于…》答记者问"），绝不截断
    if (!/[局部委厅署院办会组府司处站所中心号）)\s]$/.test(prefix)) return t;
    return t.slice(idx);
  }
  // 「新」徽标阈值与主页设置共用：优先走 NewsRegistry.isRecent（读 kv news_new_days），
  // 未加载 registry 时回退固定 3 天
  function isRecent(d) {
    if (window.NewsRegistry && typeof window.NewsRegistry.isRecent === 'function') {
      return window.NewsRegistry.isRecent(d);
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || '');
    if (!m) return false;
    const diff = (Date.now() - +new Date(+m[1], +m[2] - 1, +m[3])) / 86400000;
    return diff >= 0 && diff <= 3;
  }
  function dateSort(a, b) { return parseDate(b.date) - parseDate(a.date); }

  window.ShhjCommon = {
    docPrefix: docPrefix, PREFIX_RE: PREFIX_RE,
    parseDate: parseDate, escapeHtml: escapeHtml,
    cleanTitle: cleanTitle, isRecent: isRecent, dateSort: dateSort
  };
})();
