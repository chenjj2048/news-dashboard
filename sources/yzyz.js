/* ===== 数据源：一瑜中的（华创证券张瑜团队 · 微信公众号，券商研报组） =====
 *
 * 双通道抓取（2026-10-03 定稿）：API 主、SSR 备，任一失效另一通道自动顶上。
 *  A. 主通道 · 官方 API：https://api.reportify.cn/reports?page_num=N&page_size=100&channel_id=S107...
 *     匿名 GET 返回干净 JSON（网页端翻页即走此接口，从 JS bundle 的 reportServices.query 挖出）；
 *     page_size 可放大，全库 736 条仅 8 页，批量低频不易触发反爬。
 *  B. 备用通道 · SSR HTML：列表页 self.__next_f.push 的 flight chunk（仅 page=1 带 10 条，
 *     翻页在客户端且 page_size 参数被服务端忽略，故只兜底最新一页）。
 *     chunk 是 JS 字符串字面量：须先完整反转义（\" → "、\u0026 → &）再括号深度扫描 + JSON.parse，
 *     直接在原始 HTML 上扫/解析必挂；"5:[" 的编号是构建产物，精确匹配失败时按 "N:[ + defaultData 兜底。
 *
 * 时间口径（经微信原文页实测验证）：
 *  publish_at = 真实发布时间（与微信页 ct/createTime 一致，差 ≤1 分钟）→ date，用于显示与排序
 *  created_at = reportify 爬虫收录时间（批次特征，晚 35 分钟~22 小时）→ firstSeen，供新旧判断
 *  （registry.freshDateOf 统一回退 firstSeen || date，其他源无 firstSeen 行为不变）
 *
 * 缓存不设上限（itemLimit: Infinity，有多少存多少长期保留，千条约 0.2MB）；
 * 增量抓取按收录序翻页、连续 3 条已在缓存即停（防补录乱序漏新）。
 * 条目附带 series（系列名，从标题「——后缀」提取：剥期数/编号、月度点评按主题归并），供 yzyz_all.html 分节。
 */
(function () {
  const { register, GROUP } = window.NewsRegistry;

  const CHANNEL_ID = 'S10732104799318022';
  const API_BASE = 'https://api.reportify.cn/reports';
  const LIST_URL = 'https://reportify.cn/channels/' + CHANNEL_ID + '/documents';
  const PAGE_SIZE = 100;        // API 单页条数（实测有效上限）
  const MAX_PAGES = 50;         // 硬上限 ≈5000 条保险（正常全库 8 页）
  const OVERLAP_STOP = 3;       // 增量停止：连续 N 条已在缓存即认为到达旧数据区
  const PAGE_DELAY_MS = 300;    // 页间隔防限频
  const CN_NUM = '一二三四五六七八九十百';
  const SERIES_ALIAS = { '张瑜旬度纪要': '张瑜旬度会议纪要' };

  // ---------- 公共：条目映射（双通道共用） ----------
  const bjDate = ms => (ms ? new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10) : '');
  function toItem(it) {
    const title = String(it.title || it.report_title || '').trim();
    let url = String(it.original_url || '').trim();
    if (!title || !/^https?:\/\//i.test(url)) return null;
    if (/^http:\/\//i.test(url)) url = 'https://' + url.slice(7);
    return {
      date: bjDate(Number(it.publish_at) || Number(it.created_at)),
      firstSeen: bjDate(Number(it.created_at) || Number(it.publish_at)),
      series: seriesOf(title),
      title: title,
      url: url
    };
  }

  // 系列：标题「——后缀」。剥期数（第N期/No.N/系列中文数字/括号期号）、
  // 月度数据点评按主题归并（8月PMI数据点评 → PMI数据点评），无后缀归「其他」
  function seriesOf(title) {
    if (title.indexOf('——') < 0) return '其他';
    const parts = title.split('——');
    let tail = parts[parts.length - 1].trim()
      .replace(/第\d+期$/, '')
      .replace(/No\.?\s*\d+$/i, '')
      .replace(new RegExp('系列[' + CN_NUM + ']+$'), '')
      .replace(/[（(]第?\d+[期）)]$/, '')
      .replace(/^\d{4}年/, '')
      .replace(/美国\d{1,2}月/, '美国')
      .replace(/^\d{1,2}月/, '')
      .replace(/[—\s-]+$/, '')
      .trim();
    return SERIES_ALIAS[tail] || tail || '其他';
  }

  // 大类映射（yzyz_all.html 顶部筛选用）：海外（含全球/美国/美联储/出口/汇率等关键词）、
  // 其他（公司事务：策略会实录/招聘）、其余具名系列归国内。规则透明可调，改这里即可。
  function categoryOf(series) {
    if (!series || series === '其他') return '其他';
    if (/(华创证券|招聘|调研|论文|文献)/.test(series)) return '其他';
    if (/进出口/.test(series)) return '国内';   // 「进出口数据点评」是国内海关数据，先于「出口」关键词判断
    if (/海外|全球|美国|美债|美股|美元|美联储|FOMC|非农|特朗普|杰克逊霍尔|外需|出口|汇率|人民币|外汇|跨境/.test(series)) return '海外';
    return '国内';
  }

  // 新条目 + 缓存按 url 合并去重（fresh 优先保新值），发布日倒序、同日按收录日倒序
  function dedupeSort(fresh, cachedItems) {
    const seen = new Set();
    const merged = [];
    for (const it of fresh.concat(cachedItems || [])) {
      if (!it.url || seen.has(it.url)) continue;
      seen.add(it.url);
      merged.push(it);
    }
    merged.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.firstSeen || '').localeCompare(a.firstSeen || ''));
    return merged;
  }

  // ---------- 通道 A：API JSON 分页 ----------
  function apiUrl(pageNum) {
    return API_BASE + '?page_num=' + pageNum + '&page_size=' + PAGE_SIZE + '&channel_id=' + CHANNEL_ID;
  }
  async function fetchViaApi(ctx) {
    const known = new Set(ctx.cachedItems.map(it => it.url));
    const incremental = known.size > 0;
    const out = [];
    let bytes = 0, proxy = -1, sinceOverlap = 0;
    for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
      const r = await ctx.fetchViaProxy(apiUrl(pageNum), { onProxy: ctx.reportProxy }, ctx.preferred);
      if (!r) return null;                                   // 任一页失败 → 整体降级
      let d;
      try { d = JSON.parse(r.txt); } catch (e) { return null; }
      const pageItems = Array.isArray(d.items) ? d.items : [];
      bytes += r.txt.length;
      proxy = r.proxy;
      if (!pageItems.length) break;
      for (const raw of pageItems) {
        const it = toItem(raw);
        if (!it) continue;
        if (known.has(it.url)) {
          if (incremental && ++sinceOverlap >= OVERLAP_STOP) return finish(ctx, out, bytes, proxy);
        } else {
          sinceOverlap = 0;
          known.add(it.url);
          out.push(it);
        }
      }
      if (d.total_page && pageNum >= d.total_page) break;    // 翻到库底
      await new Promise(res => setTimeout(res, PAGE_DELAY_MS));
    }
    return finish(ctx, out, bytes, proxy);

    function finish(ctx2, fresh, bytes2, proxy2) {
      return { items: dedupeSort(fresh, ctx2.cachedItems), bytes: bytes2, proxy: proxy2 };
    }
  }

  // ---------- 通道 B：SSR HTML flight chunk（备用，仅最新一页） ----------
  // JS 字符串字面量反转义：start 须指向起始引号（处理 \" 、\\ 、\uXXXX 及常见控制符）
  function readJsString(html, start) {
    const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
    let out = '';
    for (let i = start + 1; i < html.length; i++) {
      const c = html[i];
      if (c === '"') return out;
      if (c !== '\\') { out += c; continue; }
      const n = html[i + 1];
      if (n === 'u') {
        const v = parseInt(html.slice(i + 2, i + 6), 16);
        out += Number.isNaN(v) ? '\uFFFD' : String.fromCharCode(v);
        i += 5;
      } else {
        out += (n in ESC) ? ESC[n] : n;
        i += 1;
      }
    }
    return out;
  }
  // 括号深度扫描（标准 JSON 字符串状态机）：start 须指向 '['，返回平衡的 "[...]" 文本
  function scanArray(text, start) {
    let depth = 0, instr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (instr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') instr = false;
      } else if (c === '"') instr = true;
      else if (c === '[') depth++;
      else if (c === ']') { if (--depth === 0) return text.slice(start, i + 1); }
    }
    return null;
  }
  // 递归找 items 数组：flight 外层是 ["$","$L35",null,{"defaultData":{...}}]，优先 defaultData 形态
  function findItems(o) {
    if (Array.isArray(o)) {
      for (const seg of o) {
        if (seg && seg.defaultData && Array.isArray(seg.defaultData.items)) return seg.defaultData.items;
      }
      for (const seg of o) { const r = findItems(seg); if (r) return r; }
    } else if (o && typeof o === 'object') {
      if (Array.isArray(o.items)) return o.items;
      for (const k in o) { const r = findItems(o[k]); if (r) return r; }
    }
    return null;
  }
  function parse(html) {
    let at = html.search(/"5:\[/);   // 精确：当前构建是 chunk 5
    if (at < 0) {
      const re = /"(\d+):\[/g;       // 兜底：构建后编号可能变（5→N），取紧随含 defaultData 的候选
      let c;
      while ((c = re.exec(html))) {
        if (html.slice(c.index, c.index + 300).indexOf('defaultData') >= 0) { at = c.index; break; }
      }
    }
    if (at < 0) { console.warn('[yzyz] SSR 未能定位 flight chunk（页面结构可能变化）'); return []; }
    const raw = readJsString(html, at);
    const lb = raw.indexOf('[');
    if (lb < 0) return [];
    const arrText = scanArray(raw, lb);
    if (!arrText) return [];
    let arr;
    try { arr = JSON.parse(arrText); } catch (e) { return []; }
    const out = [];
    for (const raw of (findItems(arr) || [])) {
      const it = toItem(raw);
      if (it) out.push(it);
    }
    return out;
  }
  async function fetchViaSsr(ctx) {
    const r = await ctx.fetchViaProxy(LIST_URL + '?page=1', { onProxy: ctx.reportProxy }, ctx.preferred);
    if (!r) return null;
    const fresh = parse(r.txt);
    if (!fresh.length) return null;
    return { items: dedupeSort(fresh, ctx.cachedItems), bytes: r.txt.length, proxy: r.proxy };
  }

  // ---------- fetchMulti：API 优先，SSR 降级 ----------
  async function fetchMulti(ctx) {
    try {
      const viaApi = await fetchViaApi(ctx);
      if (viaApi) return viaApi;
    } catch (e) { console.warn('[yzyz] API 通道异常:', e && e.message); }
    console.warn('[yzyz] API 通道失效，降级 SSR HTML 单页通道（仅最新 10 条）');
    try {
      return await fetchViaSsr(ctx);
    } catch (e) {
      console.warn('[yzyz] SSR 通道异常:', e && e.message);
      return null;
    }
  }

  register({
    id: 'yzyz',
    group: GROUP.yanbao,
    name: '一瑜中的',
    url: LIST_URL,
    list: LIST_URL + '?page=1',
    itemLimit: Infinity,          // 有多少存多少，长期保留
    refreshHours: 6,              // 研报一天 1~3 篇，6h 刷新足够
    moreLink: { label: '全部系列', url: 'yzyz_all.html' },
    categoryOf: categoryOf,       // 系列 → 大类（国内/海外/其他），yzyz_all.html 顶部筛选用
    fetchMulti: fetchMulti,
    parse: parse                  // SSR HTML 解析器（备用通道核心）
  });
})();
