/* ===== 数据源：财政部·数据发布（caizhengbu，经济金融大类） ===== */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'caizhengbu',
    group: GROUP.fin,
    name: '财政部·数据发布',
    url: 'https://www.mof.gov.cn/gkml/caizhengshuju/',
    list: 'https://www.mof.gov.cn/gkml/caizhengshuju/',
    base: 'https://www.mof.gov.cn',
    curDir: 'https://www.mof.gov.cn/gkml/caizhengshuju/',
    parse(html, def) {
      // <a href="..." title='标题'>...</a><span>2026-06-29</span>
      const re = /<a href="([^"]+)"[^>]*title='([^']*)'[^>]*>[\s\S]*?<\/a>\s*<span>\s*(\d{4}-\d{2}-\d{2})\s*<\/span>/g;
      const out = []; let m;
      while ((m = re.exec(html))) {
        const title = m[2].trim();
        if (!title || title.indexOf('彩票') >= 0) continue;
        out.push({ date: m[3], title, url: absUrl(m[1], def.base, def.curDir) });
      }
      return out;
    }
  });
})();
