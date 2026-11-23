/* ===== 数据源：中国证监会·证监会要闻（csrc，经济金融大类） =====
 *
 * 栏目页 https://www.csrc.gov.cn/csrc/c100028/common_xq_list.shtml 是纯前端动态渲染：
 *   <ul id="list"> 为空，列表由 /csrc/xhtml/js/common_xq_list.js 请求 CMS 检索接口后填充。
 *
 * 数据链路（经实际抓包验证，2026-10）：
 *  1. 栏目页 <meta name="channelid" content="a1a078ee0bc54721ab6b148884c784a8"> 即栏目 ID
 *  2. 列表接口（GET）：
 *     https://www.csrc.gov.cn/searchList/{channelid}
 *       ?_isJson=true&_pageSize=20&_template=index&page=1
 *     _pageSize 服务端上限 20（传更大也只返回 20 条）；第 1 页覆盖约 1.5 个月
 *  3. 返回 { data:{ total, rows, page, results:[...] } }，单条字段：
 *     title / url（协议相对 //www.csrc.gov.cn/...）/ publishedTimeStr（YYYY-MM-DD HH:mm:ss，北京时间）
 *     / publishedTime（毫秒时间戳，兜底）/ contentHtml + content（正文，占响应 50%+，无法通过参数关闭）
 *  4. 列表顺序 = 置顶 + 时间倒序（首条常为头条，如金融街论坛演讲日期早于其后条目）；
 *     由 registry 的 normalizeItems 统一按日期倒序归位（与央行口径一致）
 *  5. 响应体积 135~260KB（随正文长度波动），本地代理 0.5~1s；
 *     公共代理对大响应易超时/限流，本源强依赖本地代理（与其他政府源一致）
 *
 * 设计：单请求取最新 20 条（不翻页），默认 1h 刷新；itemLimit 默认 20 与接口一致。
 * 标题 HTML 实体解码、日期排序、缓存旧数据规范化均由 registry 统一处理，本源只做字段映射。
 */
(function () {
  const { register, absUrl, GROUP } = window.NewsRegistry;

  const CHANNEL_ID = 'a1a078ee0bc54721ab6b148884c784a8';   // 栏目 ID（取自栏目页 <meta name="channelid">）
  const BASE = 'https://www.csrc.gov.cn';
  const LIST_URL = BASE + '/searchList/' + CHANNEL_ID +
    '?_isJson=true&_pageSize=20&_template=index&page=1';

  register({
    id: 'csrc',
    group: GROUP.fin,
    name: '中国证监会',
    url: BASE + '/csrc/c100028/common_xq_list.shtml',   // 栏目页（底部表格 / 卡片头部点击跳转）
    list: LIST_URL,                                     // 列表接口（JSON）
    base: BASE,
    parse(raw, def) {
      let j;
      try { j = JSON.parse(raw); } catch (e) { return []; }   // 代理截断/接口改版 → 空结果，走 emptyProbe 保留旧缓存
      const list = (j && j.data && j.data.results) || [];
      const out = [];
      for (const it of list) {
        const title = String(it.title || '').trim();
        let url = String(it.url || '').trim();
        if (!title || !url) continue;
        // url 为协议相对（//www.csrc.gov.cn/...）→ 补 https:；其余相对路径按站点根兜底
        if (url.startsWith('//')) url = 'https:' + url;
        else if (!/^https?:\/\//i.test(url)) url = absUrl(url, def.base, def.base + '/');
        // 日期：publishedTimeStr 即页面显示口径（北京时间）；兜底毫秒时间戳，+8h 后取日期
        let date = String(it.publishedTimeStr || '').slice(0, 10);
        if (!date && it.publishedTime) {
          const ms = Number(it.publishedTime);
          if (isFinite(ms) && ms > 0) date = new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
        }
        if (!date) continue;
        out.push({ date, title, url });
      }
      return out;
    }
  });
})();
