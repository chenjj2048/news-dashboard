/* ===== 数据源：国家税务总局·政策法规库（shuiwu，经济金融大类） =====
 *
 * 数据链路（经实际抓包验证）：
 *  1. 法规库列表页 https://fgk.chinatax.gov.cn/zcfgk/c100006/listflfg.html
 *     是服务端渲染 + layui 前端分页（分页由 JS 驱动，无独立 URL 参数）
 *  2. 列表数据实际来自内嵌 JS getManuscript.js 的 POST 接口：
 *     https://www.chinatax.gov.cn/getFileListByCodeId
 *     请求体 JSON：{ codeId:'', channelId:'29a88b67e4b149cfa9fac7919dfb08a5',
 *                   page, size }（channelId 为页面变量硬编码值，codeId 留空取全量）
 *  3. 返回 { code:0, results:{ data:{ page, total, results:[...] } } }
 *     单条：title / titleHtml（标题，保留机构间空格）、url（http 绝对地址）、
 *     publishedTime（毫秒时间戳）、domainMetaList（元数据集数组）
 *  4. 成文日期 = domainMetaList 中「政策库默认元数据集」resultList[1].value（YYYY-MM-DD）
 *  5. 发文字号 = domainMetaList 中「政策文件信息」resultList[6].value（如「财政部 税务总局公告2026年第27号」）
 *
 * 设计：低频源（法规库月更几十条），一次 POST 取最新 20 条，24h 刷新一次，
 * 避免频繁打反爬接口；刷新间隔内复用缓存（与 shhj 公文类同一策略）
 */
(function () {
  const { register, GROUP } = window.NewsRegistry;
  register({
    id: 'shuiwu',
    group: GROUP.fin,
    name: '国家税务总局',
    url: 'https://fgk.chinatax.gov.cn/zcfgk/c100006/listflfg.html',
    list: 'https://www.chinatax.gov.cn/getFileListByCodeId',
    method: 'POST',
    itemLimit: 20,
    refreshHours: 12,   // 低频源：法规更新慢。原 24h，2026-09-02 用户要求最长 12h → 改为 12h（force 可强制）
    body: {
      codeId: '',                                  // 留空 = 全部（与页面内嵌 JS 一致）
      channelId: '29a88b67e4b149cfa9fac7919dfb08a5', // 法规库频道代码（页面变量）
      page: 1,
      size: 20
    },
    parse(raw, def) {
      let j;
      try { j = JSON.parse(raw); } catch (e) { return []; }
      const d = (j && j.results && j.results.data) || {};
      const list = d.results || [];
      const out = [];
      for (const it of list) {
        // 标题用 titleHtml：保留机构名之间的空格（title 字段去空格，如「财政部税务总局」）；
        // 可能带 <em> 高亮标签，统一剥离
        const title = String(it.titleHtml || it.title || '')
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .trim();
        if (!title) continue;
        // 成文日期：遍历元数据集按名称取（比固定下标稳）
        let date = '';
        for (const dm of (it.domainMetaList || [])) {
          const rl = dm.resultList || [];
          if (dm.domainMetadataName === '政策库默认元数据集' && rl[1] && rl[1].value) date = rl[1].value;
        }
        // 兜底：成文日期缺失时用 publishedTime 毫秒时间戳
        if (!date && it.publishedTime) {
          const dd = new Date(it.publishedTime);
          if (!isNaN(dd.getTime())) {
            date = dd.getFullYear() + '-' +
              String(dd.getMonth() + 1).padStart(2, '0') + '-' +
              String(dd.getDate()).padStart(2, '0');
          }
        }
        if (!date) continue;
        // 跳转地址：接口返回 www.chinatax.gov.cn 域名（实测连接被断连、不可达）；而列表页
        // 相对路径解析到 fgk.chinatax.gov.cn（实测 200 可访问），统一改用 fgk 域名 + 原路径
        const url = 'https://fgk.chinatax.gov.cn' + String(it.url || '').replace(/^https?:\/\/[^/]+/i, '');
        if (!/^https:\/\/fgk\.chinatax\.gov\.cn\//i.test(url)) continue;
        out.push({ date, title, url });
      }
      return out;
    }
  });
})();