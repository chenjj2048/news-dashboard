/* ===== 数据源：国家金融与发展实验室（nifd，经济金融大类） ===== */
(function () {
  const { register, normalizeDate, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'nifd',
    group: GROUP.fin,
    name: '国家金融与发展实验室',
    url: 'http://www.nifd.cn/Research',
    list: 'http://www.nifd.cn/Research',
    base: 'http://www.nifd.cn',
    parse(html, def) {
      // <div class="qr-main-item"><h4 class="ellipsis"><a href="/SeriesReport/Details/4929">标题</a></h4><span>[2026年06月09日]</span>
      const re = /<div\s+class="qr-main-item[^"]*">\s*<h4\s+class="ellipsis"[^>]*>\s*<a[^>]*href="(\/SeriesReport\/Details\/\d+)"[^>]*>\s*([\s\S]*?)\s*<\/a>\s*<\/h4>\s*<span[^>]*>\s*\[(\d{4}年\d{2}月\d{2}日)\]\s*<\/span>/g;
      const out = []; let m;
      while ((m = re.exec(html))) out.push({ date: normalizeDate(m[3]), title: m[2].trim(), url: absUrl(m[1], def.base, def.base + '/') });
      return out;
    }
  });
})();
