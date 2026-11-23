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
        // 日期口径（2026-10-20 修正）：display_date 是毫秒时间戳（东八区时刻），
        // 统一按「北京时间」取日期 —— 显式 +8h 后取 UTC 日期。
        // 旧写法 new Date(ms).toISOString() 是 UTC 口径，北京时间 0~8 点发布的条目会显示成前一天。
        // 另容错秒级时间戳（< 1e12 视为秒）。
        let date = '';
        const rawTs = Number(it.display_date);
        if (isFinite(rawTs) && rawTs > 0) {
          const ms = rawTs < 1e12 ? rawTs * 1000 : rawTs;
          date = new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
        }
        out.push({ date, title, url: it.url || '' });
      }
      return out;
    }
  });
})();
