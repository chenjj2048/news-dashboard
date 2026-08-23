/* ===== 数据源注册表：统一数据获取接口（注册表 + 策略 + 模板方法 + 责任链） =====
 *
 * 单一职责拆解：
 *  1. 注册表      —— register / list / get          管理数据源定义
 *  2. 分组元信息  —— GROUPS / GROUP / groupMeta      分组权威定义（源文件与渲染层共用，消除魔法字符串）
 *  3. 抓取链路    —— fetchItems / fetchViaProxy     实时抓取（CORS代理）→ localStorage 缓存 降级
 *  4. 缓存        —— loadCache / saveCache          localStorage 读写
 *  5. 工具函数    —— absUrl / normalizeDate / isRecent  各源解析器复用的纯函数
 *
 * 新增数据源 = 新建 sources/xxx.js 调 register()，其余文件不动。
 *
 * 脚本加载顺序：registry.js → 各源 xxx.js → index.html 内嵌渲染 JS
 */
(function (global) {
  'use strict';

  // ==================== 分组元信息（权威定义，渲染层与源文件均引用此处） ====================
  const GROUPS = [
    { id: 'latest', name: '🔥 最新',    cls: 'g-latest', tag: '',     tagCls: '' },
    { id: 'fin',    name: '📊 经济金融', cls: 'g-fin',    tag: '财经', tagCls: 'fin' },
    { id: 'soil',   name: '🌱 土壤环保', cls: 'g-soil',   tag: '土壤', tagCls: 'soil' },
    { id: 'urban',  name: '🏗️ 规划建设', cls: 'g-urban',  tag: '规划', tagCls: 'urban' }
  ];
  const GROUP = { latest: 'latest', fin: 'fin', soil: 'soil', urban: 'urban' };
  const GROUP_BY_ID = Object.fromEntries(GROUPS.map(g => [g.id, g]));
  function groupMeta(id) { return GROUP_BY_ID[id] || null; }

  // ==================== 时间/条数阈值（统一口径，一处定义处处引用） ====================
  // 命名约定：_MS 结尾是毫秒，_DAYS 结尾是天数，_ITEMS/_LIMIT 结尾是条数。
  const WINDOW = {
    CACHE_MAX_AGE_MS:    90 * 24 * 3600 * 1000, // 本地缓存保质期：90 天。某源超 90 天未更新则缓存作废，重新抓取
    REFRESH_INTERVAL_MS: 1 * 3600 * 1000,       // 防频繁刷新：1 小时内复用缓存，不重复联网（force=true 可强制）
    NEW_BADGE_DAYS:      3,                     // 「新」红色徽标门槛：日期在最近 3 天内才标"新"
    LATEST_WINDOW_DAYS:  30,                    // 「🔥 最新」聚合栏收录窗口：只收近 30 天条目
    LATEST_MAX_ITEMS:    40,                    // 「🔥 最新」栏最多显示 40 条（跨源合并去重后再截断）
    SOURCE_ITEM_LIMIT:   20                     // 单源联网抓取后最多缓存 20 条（> 每栏显示条数，为最新栏留合并余量）
  };

  // ==================== 源注册表 ====================
  const REG = new Map();   // id -> def
  function register(def) {
    if (!def || !def.id) throw new Error('数据源缺少 id');
    if (!def.parse || typeof def.parse !== 'function') throw new Error('数据源 ' + def.id + ' 缺少 parse 解析器');
    if (!GROUP_BY_ID[def.group]) throw new Error('数据源 ' + def.id + ' 的分组 "' + def.group + '" 未在 GROUPS 中定义');
    REG.set(def.id, def);
    return def;
  }
  function list() { return Array.from(REG.values()); }   // 注册顺序 = 显示顺序
  function get(id) { return REG.get(id); }

  // ==================== 缓存 ====================
  function cacheKey(id) { return 'news_cache_' + id; }
  function loadCache(id) {
    try {
      const o = JSON.parse(global.localStorage.getItem(cacheKey(id)) || 'null');
      if (!o || !Array.isArray(o.items) || !o.items.length) return null;
      if (Date.now() - o.ts > WINDOW.CACHE_MAX_AGE_MS) return null;
      return o;
    } catch (e) { return null; }
  }
  function saveCache(id, items) {
    try { global.localStorage.setItem(cacheKey(id), JSON.stringify({ ts: Date.now(), items })); } catch (e) {}
  }
  function clearCache(id) {
    try { global.localStorage.removeItem(cacheKey(id)); } catch (e) {}
  }
  function clearAllCache() {
    for (const def of REG.values()) clearCache(def.id);
  }

  // ==================== 公共 CORS 代理（按序尝试，任一成功即用） ====================
  const PROXIES = [
    { name: 'cors.sh',    build: u => 'https://proxy.cors.sh/' + u },
    { name: 'codetabs',   build: u => 'https://api.codetabs.com/v1/proxy/?quest=' + encodeURIComponent(u) },
    { name: 'allorigins', build: u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u) },
    { name: 'thingproxy', build: u => 'https://thingproxy.freeboard.io/fetch/' + u }
  ];

  // ==================== 统一抓取链路 ====================
  // 代理遍历顺序：从 preferred（首选代理下标）开始，其余代理按定义顺序兜底。
  // 首个代理失败时才回退到其他代理 —— 并发抓取时把压力按源分散到不同代理上，
  // 避免所有源同时打爆同一个首选代理而触发限流/封禁。
  function proxyOrder(preferred) {
    const n = PROXIES.length;
    const order = [];
    for (let i = 0; i < n; i++) order.push((preferred + i) % n);
    return order;
  }
  // 返回: 响应文本（成功）；null（所有代理失败）
  // preferred：可选的首选代理下标（缺省/非法 = 从第 0 个开始）
  async function fetchViaProxy(target, opts, preferred) {
    const method = (opts && opts.method) || 'GET';
    const body = (opts && opts.body) || null;
    const start = (typeof preferred === 'number' && preferred >= 0) ? preferred : 0;
    for (const idx of proxyOrder(start)) {
      const p = PROXIES[idx];
      try {
        const init = { cache: 'no-store', method };
        if (method === 'POST') {
          init.headers = { 'Content-Type': 'application/json;charset=UTF-8', 'x-request-method': 'POST' };
          init.body = body;
        }
        const r = await fetch(p.build(target), init);
        if (!r.ok) { console.warn('[news] 代理 ' + p.name + ' HTTP ' + r.status); continue; }
        const txt = await r.text();
        if (txt && txt.length > 200) return txt;
        console.warn('[news] 代理 ' + p.name + ' 返回内容过短');
      } catch (e) { console.warn('[news] 代理 ' + p.name + ' 失败: ' + e.message); }
    }
    return null;
  }

  // force=true 忽略 1 小时间隔强制联网；否则 1h 内有缓存直接复用
  // 返回: items 数组（抓取成功，可能为空）；null（网络失败，调用方回退缓存）
  async function fetchItems(def, force, preferred) {
    const c = loadCache(def.id);
    if (!force && c && (Date.now() - c.ts <= WINDOW.REFRESH_INTERVAL_MS)) return c.items;
    const method = def.method || 'GET';
    const body = method === 'POST' ? JSON.stringify(def.body || {}) : null;
    let raw = await fetchViaProxy(def.list, { method, body }, preferred);
    if (!raw) raw = await fetchViaProxy(def.list, { method, body }, preferred);  // 首次失败重试一次（代理偶发抖动容错）
    if (!raw) return null;
    const items = (def.parse(raw, def) || []).slice(0, WINDOW.SOURCE_ITEM_LIMIT);
    if (items.length) saveCache(def.id, items);
    return items;
  }

  // ==================== 工具函数（各源解析器复用） ====================
  function absUrl(href, base, curDir) {
    if (/^https?:\/\//i.test(href)) return href;
    let h = href;
    while (h.startsWith('../')) {
      h = h.slice(3);
      if (curDir.endsWith('/')) curDir = curDir.slice(0, -1);
      curDir = curDir.slice(0, curDir.lastIndexOf('/') + 1);
    }
    if (h.startsWith('/')) {
      try { return new URL(base).origin + h; } catch (e) { return base + h; }
    }
    return curDir + h;
  }
  function normalizeDate(s) {
    if (!s) return '';
    let m = /(\d{4})\s*年\s*(\d{2})\s*月\s*(\d{2})\s*日/.exec(s);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) return m[0];
    return s.trim();
  }
  // 判断日期是否在 NEW_BADGE_DAYS 天内（「新」徽标）
  function isRecent(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '');
    if (!m) return false;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    const diff = (new Date() - d) / 86400000;
    return diff >= 0 && diff <= WINDOW.NEW_BADGE_DAYS;
  }

  global.NewsRegistry = {
    register, list, get, fetchItems, loadCache, clearCache, clearAllCache,
    fetchViaProxy, PROXY_COUNT: PROXIES.length,
    GROUPS, GROUP, groupMeta, WINDOW,
    absUrl, normalizeDate, isRecent
  };
})(window);
