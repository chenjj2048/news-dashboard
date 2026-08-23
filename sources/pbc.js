/* ===== 数据源：中国人民银行（pbc，经济金融大类） ===== */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;
  register({
    id: 'pbc',
    group: GROUP.fin,
    name: '中国人民银行',
    url: 'https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html',
    list: 'https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html',
    base: 'https://www.pbc.gov.cn',
    parse(html, def) {
      // <td height="22" align="left">...<a href="..." title="标题" istitle...>...</a>...<span class="hui12">2026-07-11</span>...</td>
      const blockRe = /<td[^>]*height="22"[^>]*align="left"[^>]*>([\s\S]*?)<\/td>/g;
      const out = []; let b;
      while ((b = blockRe.exec(html))) {
        const blk = b[1];
        const hm = /<a[^>]*href="([^"]+)"[^>]*title="([^"]*?)"\s*istitle/.exec(blk);
        const dm = /<span[^>]*class="hui12"[^>]*>(\d{4}-\d{2}-\d{2})<\/span>/.exec(blk);
        if (hm && dm) {
          const title = hm[2].trim();
          if (title) out.push({ date: dm[1], title, url: absUrl(hm[1], def.base, def.base + '/') });
        }
      }
      return out;
    }
  });
})();
