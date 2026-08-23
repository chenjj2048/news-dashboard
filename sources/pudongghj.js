/* ===== 数据源：上海市浦东新区规划和自然资源局·最新政府信息公开（pudongghj，规划建设大类） =====
 *
 * 与 ghzyj 同为规划建设(urban)分组，但本源数据接口为 POST JSON（非 HTML 页面），
 * 由 registry 的 method:'POST' + body 统一转发；parse 接收的是接口返回的 JSON 字符串。
 * 需求：剔除标题包含「电梯」字样的条目（加装电梯公示等），过滤后显示。
 */
(function () {
  const { register, GROUP } = window.NewsRegistry;
  register({
    id: 'pudongghj',
    group: GROUP.urban,
    name: '浦东新区规划和自然资源局',
    url: 'https://www.pudong.gov.cn/zwgk/zwgk_zfxxgkml_abmdr14_zfbm_ghhzrzyj/index.html',
    list: 'https://www.pudong.gov.cn/zwgk-search-front/api/data/search',
    method: 'POST',
    body: { channelList: ['14439'], pageSize: 20 },
    parse(raw) {
      // 接口返回 { code, message, data:{ list:[{ title, url, display_date(ms), ... }] } }
      let j;
      try { j = JSON.parse(raw); } catch (e) { return []; }
      const list = (j && j.data && j.data.list) || [];
      const out = [];
      for (const it of list) {
        const title = (it.title || '').trim();
        if (!title) continue;
        // 需求：剔除标题包含「电梯」字样的条目
        if (title.indexOf('电梯') !== -1) continue;
        const date = it.display_date
          ? new Date(it.display_date).toISOString().slice(0, 10)   // 毫秒时间戳 → YYYY-MM-DD
          : '';
        out.push({ date, title, url: it.url || '' });
      }
      return out;
    }
  });
})();
