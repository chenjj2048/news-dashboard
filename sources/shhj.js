/* ===== 数据源：上海市生态环境局·主动公开公文（shhj，上海市生态环境局大类，1源N块） =====
 *
 * 分组：♻️ 上海市生态环境局（huanbao）—— 独立大类，组内按文号平铺展开沪环规/沪环评/沪环水等卡片
 * （与「🏗️ 规划建设」下多个源并列展示的形态一致，无嵌套容器）
 * 数据链路（经实际抓包验证）：
 *  1. 搜索页 https://www.shanghai.gov.cn/gwk/search/index 是 Vue 应用，
 *     其内联 JS 调用 POST https://www.shanghai.gov.cn/gwk/search/data（主动公开公文库检索接口）
 *  2. 请求体为 JSON：{ pageNo, pageSize, keyword, unitType, publishDate,
 *     indexNo, documentAgency, documentPublishYear, documentNum, theme }
 *  3. 市生态环境局 在机构下拉框中对应 unitType = '0024'
 *  4. 返回 { code:0, msg:'success', page:{ count, list:[...] } }，按 publish_date 倒序
 *  5. 单条字段：title、publish_date（YYYY-MM-DD HH:mm:ss）、display_date、
 *     id（32位hex）、index_no、agency、document_agency（文号，如「沪环规」）等
 *  6. 列表模板链接规则：<a :href='"/gwk/search/content/"+item.id'> → 详情页
 *     https://www.shanghai.gov.cn/gwk/search/content/{id}
 *  7. 接口支持 documentAgency 参数按文号前缀精确过滤（实测：沪环规 62 / 沪环评 62 / 沪环水 11；
 *     空 = 全部 702）。本页增量分页请求（每页 30 条、遇缓存重叠即截止），按文号在呈现层拆多块。
 *
 * 分块设计（获取与呈现分离，复用 registry 的 blocks 机制）：
 *  本文件只定义 1 个父源 shhj（virtual），联网抓取走增量分页（documentAgency 留空拿全量）：
 *   - 每页 30 条、按日期倒序，某页出现缓存已有条目即只取新前缀并停止翻页（空闲时通常只传 1 小页）；
 *     首跑空缓存抓满 2 页 = 60 条；新前缀 + 缓存合并去重后落缓存、供各块拆分
 *   - blocks 里每项 { id, name, filter }，registry 自动注册派生源 shhj__tu（沪环土）等
 *   - 派生源不联网、不缓存：数据取自父源一次抓取的结果（缓存也只存父源一份），
 *     在呈现层按 filter（文号前缀）拆分到各自卡片 —— 同 URL 不重复请求、缓存不重复失效
 *   - 新增/调整分类：只需改下面的 blocks 数组（或去掉某块），其余零改动
 *
 * 文号前缀速查（2026-08 实测，前 200 条统计）：
 *  沪环规(规范性文件) 沪环评(环评审批) 沪环水(水环境) 沪环土(土壤) 沪环大气 沪环气候
 *  沪环生(生态) 沪环辐(辐射) 沪环监测 沪环执法 沪环安 沪环科 沪环函 沪环人 沪环法
 *  沪环办 沪环综 沪环督 沪环战略
 */
(function () {
  const { register, GROUP } = window.NewsRegistry;

  // 块筛选规则：按文号前缀精确匹配（document_agency 优先，index_no 兜底）
  // 2026-08-27：由「包含匹配」（indexOf）改为「规范前缀精确匹配」，与 shhj_all.html 的
  // docPrefix（shhj-common.js PREFIX_RE）完全同口径 —— 首页块卡片与页面 A 分类归属一致，
  // 不会出现「沪环土壤」公文同时命中「沪环土」块导致重复计数/跳转后条目变少
  function docPrefixOf(item) {
    const ag = String(item.docAgency || '').trim();
    let m = /(沪环[^\s〔\[\]()（）0-9]*)/.exec(ag);
    if (m) return m[1];
    const no = String(item.docNo || '').trim();
    m = /(沪环[^\s〔\[\]()（）0-9]*)/.exec(no);
    if (m) return m[1];
    return '其他';
  }
  function byDoc(prefix) {
    return item => docPrefixOf(item) === prefix;
  }

  register({
    id: 'shhj',
    group: GROUP.huanbao,
    cacheMaxAgeMs: 180 * 24 * 3600 * 1000,   // 缓存保质期半年（用户 2026-08-26 要求：沪环公文不常更新，90 天→180 天）
    name: '上海市生态环境局',
    url: 'https://www.shanghai.gov.cn/gwk/search/index',
    list: 'https://www.shanghai.gov.cn/gwk/search/data',
    method: 'POST',
    itemLimit: 1000,   // 缓存/视图上限。首跑抓满 2 页=60；调大是为「全部公文」页面 A 的
                     // 「加载更多」深翻页预留：页面 A 会把缓存撑大（最多~702条），主页刷新时
                     // 增量重叠判断保证空闲仍只传 1 小页，不会因上限大而多抓，也不会把已有缓存截断回 60
    // 低频源：公文月更几条。（2026-11-11 复测：旧 Python 版曾按 TLS 指纹拦截本接口的代理转发，
    // C# 版 cors本地代理-CSharp 无此问题，POST code=0 正常。）
    // 原 24h，2026-09-02 用户要求「最长不超过 12h，不要有 18 小时还不刷新的」→ 改为 12h
    refreshHours: 12,
    // 年份翻页（2026-08-26 定稿）：严格用原站参数（unitType=0024 + documentPublishYear=年份），
    // 每年「最新 10 条 + 随机游走 10 条」，逐年覆盖；不做按天扫描/按分类补抓。
    // 年份列表从原站页面 <option> 自动提取（当前 2026~2021，最早 2021），不硬编码。
    // 年份翻页（2026-08-26）：选「市生态环境局 + 年份」检索，单年数据量小（≤166 条）
    // 每年翻「最新 1 页（10 条）+ 随机 1 页（权重靠前、避免重复已翻页）」，
    // 逐年覆盖 2021~今年（年份从原站页面 <option> 自动提取，不硬编码）
    paged: {
      pageSize: 10,
      mode: 'year',          // year 模式：按 documentPublishYear 逐年检索
      years: 'auto',         // 'auto' = 从原站 index 页面 <option value="20xx"> 自动提取（最早 2021）
      maxPages: 17,          // 单年最多页数（166 条 / 10 ≈ 17 页，留余量）
      currentOnly: true      // 主页模式：仅抓当年（头页+随机页）；页面 A 全量翻页不走本配置
    },
    body: {
      pageNo: 1,               // 基础请求体模板；pageNo/pageSize 由 fetchPaged 逐页覆盖
      pageSize: 10,
      keyword: '',
      unitType: '0024',        // 市生态环境局（主动公开公文库机构代码）
      publishDate: '',         // 留空 = 全部（原站检索即如此）
      indexNo: '',
      documentAgency: '',      // 留空 = 全部文号：拆分交给块 filter
      documentPublishYear: '',   // year 模式时由 fetchPaged 逐年代入（如 2026）
      documentNum: '',
      theme: ''
    },
    // ===== 分块配置（按文号拆分呈现；id 前缀固定为 shhj__，块不联网只筛父源数据）=====
    // 顺序即显示顺序：沪环土、沪环规靠前，其余按文号/内容排布
    // autoBlock：静态块之外，「沪环」开头的新文号前缀（如沪环人/沪环函）由 registry
    // 在每次组装视图前从数据中自适应提取并动态加块（追加在静态块后），无需改代码
    // pinned（2026-10-20 用户要求）：主页沪环组共 6 张卡 = 固定 4 张（土/规/评/水）
    // + 动态 2 张（大气、气候及 autoBlock 自动生成的块竞争）。被 pinned 标记的块恒占固定位，
    // 不受收藏与新旧影响；大气/气候即使被收藏也不进固定位，只影响动态位的排序。
    autoBlock: { prefix: '沪环' },
    blocks: [
      { id: 'tu',    name: '沪环土',   pinned: true, filter: byDoc('沪环土') },    // 土壤
      { id: 'gui',   name: '沪环规',   pinned: true, filter: byDoc('沪环规') },    // 规范性文件
      { id: 'ping',  name: '沪环评',   pinned: true, filter: byDoc('沪环评') },    // 环评审批
      { id: 'shui',  name: '沪环水',   pinned: true, filter: byDoc('沪环水') },    // 水环境
      { id: 'daqi',  name: '沪环大气', filter: byDoc('沪环大气') },  // 大气（动态位）
      { id: 'qihou', name: '沪环气候', filter: byDoc('沪环气候') }   // 气候（动态位）
    ],
    parse(raw) {
      // 接口返回 { code:0, msg:'success', page:{ count, list:[{ id, title, publish_date, ... }] } }
      let j;
      try { j = JSON.parse(raw); } catch (e) { return []; }
      if (!j || j.code !== 0) return [];
      const list = (j.page && j.page.list) || [];
      const out = [];
      for (const it of list) {
        const title = (it.title || '').trim();
        if (!title) continue;
        // 兜底剥离可能的高亮标签（<em>…</em>）与 HTML 实体
        const clean = title
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .trim();
        if (!clean) continue;
        // 日期口径（2026-08-26 用户确认）：以「发布日期」为准 = display_date；
        // 详情页字段：印发日期=apply_date/publish_date（如 8-17）、发布日期=display_date（如 8-25）。
        // 实测 2026 年 68 条中 50 条两者不同，用 publish_date 会把 8-25 发布的排到 8-21 后面（用户曾误以为丢失）。
        const date = (it.display_date || it.publish_date || '').slice(0, 10);   // YYYY-MM-DD HH:mm:ss → YYYY-MM-DD
        const docNum = String(it.document_num || '').trim();    // 文号数字（如 19 → 「沪环规〔2026〕19号」）
        // 文号全称：沪环规〔2026〕19号；缺 document_num 时回退索引号
        const docFull = docNum
          ? String(it.document_agency || '').trim() + '〔' + (it.document_publish_year || '') + '〕' + docNum + '号'
          : String(it.index_no || '').trim();
        out.push({
          date,
          title: clean,
          url: it.id ? 'https://www.shanghai.gov.cn/gwk/search/content/' + it.id : '',
          docAgency: String(it.document_agency || '').trim(),   // 文号前缀（沪环规等）：块拆分依据
          docNo: String(it.index_no || '').trim(),              // 索引号：docAgency 缺失时兜底匹配
          docNum,                                               // 文号数字（19）
          docFull                                               // 完整文号（沪环规〔2026〕19号 / 索引号兜底）
        });
      }
      return out;
    }
  });
})();
