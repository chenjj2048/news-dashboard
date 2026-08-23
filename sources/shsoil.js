/* ===== 数据源：上海市生态环境局·土壤环境管理（shsoil） ===== */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'soil-shanghai',
    group: GROUP.soil,
    name: '上海市生态环境局·土壤环境管理',
    url: 'https://sthj.sh.gov.cn/hbzhywpt1103/hbzhywpt5309/index.html',
    list: 'https://sthj.sh.gov.cn/hbzhywpt1103/hbzhywpt5309/index.html',
    base: 'https://sthj.sh.gov.cn',
    curDir: 'https://sthj.sh.gov.cn/hbzhywpt1103/hbzhywpt5309/',
    parse(html, def) {
      // <li><a target="_blank" title="标题" href="相对路径">标题</a><span class="date">2026-06-09</span></li>
      const re = /<li>\s*<a[^>]*target="_blank"[^>]*title="([^"]*?)"[^>]*href="([^"]+)"[^>]*>[\s\S]*?<\/a>\s*<span class="date">(\d{4}-\d{2}-\d{2})<\/span>\s*<\/li>/g;
      const out = []; let m;
      while ((m = re.exec(html))) {
        const title = m[1].trim();
        const url = absUrl(m[2], def.base, def.curDir);
        if (title && url) out.push({ date: m[3], title, url });
      }
      return out;
    }
  });
})();
