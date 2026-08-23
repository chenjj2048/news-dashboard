/* ===== 数据源：上海市规划自然资源局·公示征求意见（ghzyj，规划建设大类） ===== */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'ghzyj',
    group: GROUP.urban,
    name: '上海市规划自然资源局·公示征求意见',
    url: 'https://ghzyj.sh.gov.cn/gszqyj/index.html',
    list: 'https://ghzyj.sh.gov.cn/gszqyj/index.html',
    base: 'https://ghzyj.sh.gov.cn',
    curDir: 'https://ghzyj.sh.gov.cn/gszqyj/',
    parse(html, def) {
      // <h4><a title="标题" href="相对" target="_blank" class="link-success">…</a></h4>
      // <div class="small text-muted mb-5"><i class="iconfont icon-shijian"></i> 2026年08月03日 </div>
      const re = /<h4>\s*<a[^>]*title="([^"]*?)"[^>]*href="([^"]+)"[^>]*target="_blank"[^>]*>[\s\S]*?<\/a>\s*<\/h4>\s*<div class="small text-muted mb-5">[\s\S]*?(\d{4})\s*年\s*(\d{2})\s*月\s*(\d{2})\s*日[\s\S]*?<\/div>/g;
      const out = []; let m;
      while ((m = re.exec(html))) {
        const title = m[1].trim();
        if (!title) continue;
        const date = m[3] + '-' + m[4] + '-' + m[5];
        const url = absUrl(m[2], def.base, def.curDir);
        out.push({ date, title, url });
      }
      return out;
    }
  });
})();
