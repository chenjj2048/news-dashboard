/* ===== 数据源：全国土壤环保政策（soil，生态环境部） ===== */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'soil-national',
    group: GROUP.soil,
    name: '全国土壤环保政策',
    url: 'https://www.mee.gov.cn/ywgz/trsthjbh/trsthjgl/index.shtml',
    list: 'https://www.mee.gov.cn/ywgz/trsthjbh/trsthjgl/index.shtml',
    base: 'https://www.mee.gov.cn',
    curDir: 'https://www.mee.gov.cn/ywgz/trsthjbh/trsthjgl/',
    parse(html, def) {
      // <li><span class="date">2026-06-15</span><a href="...">标题</a></li>
      const re = /<li><span class="date">(\d{4}-\d{2}-\d{2})<\/span><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/li>/g;
      const out = []; let m;
      while ((m = re.exec(html))) out.push({ date: m[1], title: m[3].trim(), url: absUrl(m[2], def.base, def.curDir) });
      return out;
    }
  });
})();
