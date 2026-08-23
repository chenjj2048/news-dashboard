/* ===== 数据源：国家统计局（stats）— 数据发布 + 数据解读 两实例共用解析器 ===== */
(function () {
  const { register, GROUP } = window.NewsRegistry;
  function parseStats(html, def) {
    // <li><a class="fl pc_1600" href="./202607/t20260713_1964100.html" title='标题'>...</a>...<span>2026-07-14</span></li>
    const re = /<li>\s*<a\s+class="fl\s+pc_1600"[^>]*href="(\.\/[^"]+)"[^>]*title='([^']+)'[^>]*>[\s\S]*?<\/a>[\s\S]*?<span>\s*(\d{4}-\d{2}-\d{2})\s*<\/span>\s*<\/li>/g;
    const out = []; let m;
    while ((m = re.exec(html))) {
      const rel = m[1].replace(/^\./, '');   // ./xxx → /xxx，相对 def.base 目录
      out.push({ date: m[3], title: m[2].trim(), url: def.base + rel });
    }
    return out;
  }
  register({
    id: 'stats-fabu',
    group: GROUP.fin,
    name: '国家统计局·数据发布',
    url: 'https://www.stats.gov.cn/sj/zxfb/',
    list: 'https://www.stats.gov.cn/sj/zxfb/index.html',
    base: 'https://www.stats.gov.cn/sj/zxfb',
    parse: parseStats
  });
  register({
    id: 'stats-jiedu',
    group: GROUP.fin,
    name: '国家统计局·数据解读',
    url: 'https://www.stats.gov.cn/sj/sjjd/',
    list: 'https://www.stats.gov.cn/sj/sjjd/index.html',
    base: 'https://www.stats.gov.cn/sj/sjjd',
    parse: parseStats
  });
})();
