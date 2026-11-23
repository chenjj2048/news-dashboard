/* ===== 数据源注册表：统一数据获取接口（注册表 + 策略 + 模板方法 + 责任链） =====
 *
 * 单一职责拆解：
 *  1. 注册表      —— register / list / get          管理数据源定义
 *  2. 分组元信息  —— GROUPS / GROUP / groupMeta      分组权威定义（源文件与渲染层共用，消除魔法字符串）
 *  3. 抓取链路    —— fetchItems / fetchViaProxy     实时抓取（CORS代理）→ 缓存 降级
 *  4. 缓存        —— 全部走 IndexedDB（caches 新闻缓存 + kv 设置/收藏/游标，见 storage 层说明）
 *  5. 工具函数    —— absUrl / normalizeDate / isRecent  各源解析器复用的纯函数
 *
 * 新增数据源 = 新建 sources/xxx.js 调 register()，其余文件不动。
 *
 * 脚本加载顺序：registry.js → 各源 xxx.js → index.html 内嵌渲染 JS
 */
(function (global) {
  'use strict';

  // ==================== 分组元信息（权威定义，渲染层与源文件均引用此处） ====================
  const GROUPS = [
    { id: 'latest', name: '🔥 最新',    cls: 'g-latest', tag: '',     tagCls: '' },
    { id: 'fin',    name: '📊 经济金融', cls: 'g-fin',    tag: '财经', tagCls: 'fin' },
    { id: 'yanbao', name: '📈 券商研报', cls: 'g-yanbao', tag: '研报', tagCls: 'yanbao' },
    { id: 'soil',   name: '🌱 土壤环保', cls: 'g-soil',   tag: '土壤', tagCls: 'soil' },
    { id: 'huanbao', name: '♻️ 上海市生态环境局', cls: 'g-huanbao', tag: '环保', tagCls: 'huanbao' },
    { id: 'urban',  name: '🏗️ 规划建设', cls: 'g-urban',  tag: '规划', tagCls: 'urban' }
  ];
  const GROUP = { latest: 'latest', fin: 'fin', yanbao: 'yanbao', soil: 'soil', huanbao: 'huanbao', urban: 'urban' };
  const GROUP_BY_ID = Object.fromEntries(GROUPS.map(g => [g.id, g]));
  function groupMeta(id) { return GROUP_BY_ID[id] || null; }

  // ==================== 时间/条数阈值（统一口径，一处定义处处引用） ====================
  // 命名约定：_MS 结尾是毫秒，_DAYS 结尾是天数，_ITEMS/_LIMIT 结尾是条数。
  const WINDOW = {
    CACHE_MAX_AGE_MS:    180 * 24 * 3600 * 1000, // 本地缓存保质期：180 天（半年，2026-08-26 用户统一要求）。某源超 180 天未更新则缓存作废，重新抓取
    REFRESH_INTERVAL_MS: 1 * 3600 * 1000,       // 默认防频繁刷新：1 小时内复用缓存不联网（force=true 可强制）
                                                 // 低频源可在 def 里用 refreshHours 覆盖
    REFRESH_MAX_HOURS:   12,                    // 刷新间隔硬上限（2026-09-02 用户要求）：任何源最长 12h 必重新联网，
                                                 // 杜绝出现 18h/24h 不刷新的源。def.refreshHours > 12 会被钳制到 12
    NEW_BADGE_DAYS:      3,                     // 「新」红色徽标门槛默认值：日期在最近 3 天内标"新"（设置区可调，kv news_new_days）
    LATEST_WINDOW_DAYS:  30,                    // 「🔥 最新」聚合栏收录窗口：只收近 30 天条目
    LATEST_MAX_ITEMS:    40,                    // 「🔥 最新」栏最多显示 40 条（跨源合并去重后再截断）
    SOURCE_ITEM_LIMIT:   20                     // 单源联网抓取后最多缓存 20 条（> 每栏显示条数，为最新栏留合并余量）
  };

  // ==================== 源注册表 ====================
  const REG = new Map();   // id -> def
  // 块展开（通用能力）：父源声明 blocks:[{ id, name, filter }] 时
  //  - 父源标记 virtual：不直接渲染卡片，仅作为「抓取单元 + 块容器 + 底部表格的聚合行」
  //  - 每块自动注册一个派生源：不联网、不缓存，数据取自父源一次抓取的结果，
  //    由块 filter(item)=>bool 在呈现层拆分（典型：1 个数据源 → 按文号 N 个分类块卡片）
  //  - 「获取与呈现分离」：同 URL 同接口只抓一次、只存一份缓存，块仅是呈现层视图
  function register(def) {
    if (!def || !def.id) throw new Error('数据源缺少 id');
    if (!def.parse || typeof def.parse !== 'function') throw new Error('数据源 ' + def.id + ' 缺少 parse 解析器');
    if (!GROUP_BY_ID[def.group]) throw new Error('数据源 ' + def.id + ' 的分组 "' + def.group + '" 未在 GROUPS 中定义');
    REG.set(def.id, def);
    if (Array.isArray(def.blocks) && def.blocks.length) {
      def.virtual = true;
      for (const b of def.blocks) registerBlock(def, b);
    }
    return def;
  }
  // 块注册（静态 blocks 与动态 autoBlock 共用）：为父源 def 注册一个派生块源
  function registerBlock(def, b) {
    if (!b || !b.id) throw new Error('数据源 ' + def.id + ' 的块缺少 id');
    const sub = {
      id: def.id + '__' + b.id,
      group: def.group,
      name: b.name || def.name + '·' + b.id,
      url: def.url,
      filter: (typeof b.filter === 'function') ? b.filter : null,   // (item)=>bool：本块筛选规则
      pinned: !!b.pinned,   // 固定卡位（2026-10-20）：声明 pinned 的块在主页恒占固定名额，
                            // 不参与动态位竞争；autoBlock 动态注册的块一律无 pinned
      parent: def.id,    // 派生源标记：指向父源 id（数据来自父源，不独立抓取/缓存）
      blockId: b.id
    };
    REG.set(sub.id, sub);
    return sub;
  }

  // ===== 动态块（autoBlock）：按文号前缀自适应加块 =====
  // 父源声明 autoBlock: { prefix: '沪环' } 时，数据（缓存镜像或实时抓取结果）里出现的
  // 该前缀文号（如「沪环人〔2026〕x号」→ 前缀「沪环人」）若没有对应静态块，
  // 自动注册为动态块追加在静态核心块之后 —— 新文号类别无需改代码即自动成卡。
  // 幂等：已注册的前缀跳过；渲染层每次组装视图前调 syncAllBlocks 即可。
  // 返回本次新增块数。
  function syncBlocks(def) {
    if (!def || !def.virtual || !def.autoBlock || !def.autoBlock.prefix) return 0;
    const cached = loadCache(def.id);   // mirror 同步读（saveCache 时实时数据已入镜像）
    if (!cached || !cached.items || !cached.items.length) return 0;
    const prefix = def.autoBlock.prefix;
    let added = 0;
    for (const it of cached.items) {
      // 文号前缀 = docAgency 去掉尾部〔〕[]（）数字部分，如「沪环人〔2026〕15号」→「沪环人」
      const m = /^[^\[\]〔〕（）()0-9]+/.exec(String(it.docAgency || ''));
      if (!m) continue;
      const p = m[0];
      if (p.indexOf(prefix) !== 0) continue;             // 只要「沪环」开头的前缀
      const blockId = 'auto_' + p;
      if (REG.has(def.id + '__' + blockId)) continue;    // 已注册（含静态块同名覆盖场景）
      // 与已有块前缀相同（如静态块已定义「沪环土」）→ 该前缀由静态块承接，不重复加。
      // 注：块 filter 一律按规范前缀「精确匹配」（见 shhj.js byDoc），不存在包含重叠，
      // 故此处仅同名覆盖；「沪环土壤」等新前缀正常单独成块
      let covered = false;
      for (const b of REG.values()) {
        if (b.parent === def.id && b.name === p) { covered = true; break; }
      }
      if (covered) continue;
      registerBlock(def, {
        id: blockId,
        name: p,
        // 与静态块（shhj.js byDoc）同一口径：规范前缀精确匹配，避免包含关系造成重复归属
        filter: item => {
          const ag = String(item.docAgency || '').trim();
          let m = /^(沪环[^\s〔\[\]()（）0-9]*)/.exec(ag);
          if (m) return m[1] === p;
          const no = String(item.docNo || '').trim();
          m = /^(沪环[^\s〔\[\]()（）0-9]*)/.exec(no);
          if (m) return m[1] === p;
          return false;
        }
      });
      added++;
    }
    return added;
  }
  // 对全部声明 autoBlock 的 virtual 父源同步动态块（渲染层组装视图前调用）
  function syncAllBlocks() {
    let added = 0;
    for (const def of Array.from(REG.values())) {
      if (def.virtual && def.autoBlock) added += syncBlocks(def);
    }
    return added;
  }
  function list() { return Array.from(REG.values()); }   // 注册顺序 = 显示顺序
  function get(id) { return REG.get(id); }

  // ==================== 运行时诊断（缓存写入失败等，供 UI 显示根因） ====================
  const diag = { writeErrors: {}, storage: 'pending' };   // storage: idb | mem（内存模式）| pending（initStorage 后确定）

  /* ===== 存储层：全部走 IndexedDB（2026-09-03 重构，localStorage 已彻底弃用） =====
   *
   * 两个 object store：
   *   caches —— 新闻缓存  { id, v, ts, items, dur, bytes, proxy, pages }
   *   kv     —— 键值数据  { k, v }（用户设置 / 收藏标签 / 翻页游标）
   *
   * 背景：file:// 下所有本地页面共享同一份 localStorage 配额（5~10MB），其他页面存量大时
   * 新闻缓存写入会静默失败 → 「每次刷新都重新抓取」。IndexedDB 配额为磁盘级，容量不再是瓶颈。
   *
   * 读路径：启动时 initStorage() 把两个 store 全量读入内存镜像（mirror / kvMirror），
   * 此后 loadCache / getKV 均为纯同步内存读，渲染层无需感知 IndexedDB 的异步性。
   * 写路径：先更新内存镜像（立即可读），再异步落盘；失败记入 diag.writeErrors。
   *
   * 旧数据：此前写入 localStorage 的 news_cache_* / news_* / shhj_* 一律不迁移，
   * 首次启动直接删除（见 purgeLegacyLocalStorage）。
   * DB 版本 2：v1 的 caches 表（记录无 v 字段）升级时重建，旧缓存清空不迁移。
   * IndexedDB 不可用时退化为纯内存模式：本次会话可用，关闭即失，不写任何 localStorage。
   */
  const IDB_NAME = 'news_cache_db';
  const IDB_VERSION = 2;                 // 结构变更时 +1（升级逻辑见 onupgradeneeded）
  const SCHEMA_VERSION = 2;              // 缓存记录结构版本：v 不匹配的记录视为无效，直接丢弃
  const STORE_CACHE = 'caches';
  const STORE_KV = 'kv';
  let idb = null;                        // 打开的 IDBDatabase；null = 内存模式（IndexedDB 不可用）
  const mirror = new Map();              // 源 id -> 缓存对象（内存镜像，同步读）
  const kvMirror = new Map();            // k -> v（设置 / 收藏 / 游标，内存镜像，同步读）
  const normalizedCache = new WeakSet(); // 已做过条目规范化的缓存对象（标题解码 + 日期排序，loadCache 幂等标记）

  function idbOpen() {
    return new Promise(resolve => {
      let req;
      try { req = global.indexedDB.open(IDB_NAME, IDB_VERSION); }
      catch (e) { return resolve(null); }
      req.onupgradeneeded = e => {
        const db = req.result;
        // v1 → v2：旧缓存记录无 v 字段、且 localStorage 降级格式已弃用 → 重建表，不迁移
        if (e.oldVersion > 0 && e.oldVersion < IDB_VERSION && db.objectStoreNames.contains(STORE_CACHE)) {
          try { db.deleteObjectStore(STORE_CACHE); } catch (er) {}
        }
        if (!db.objectStoreNames.contains(STORE_CACHE)) db.createObjectStore(STORE_CACHE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV, { keyPath: 'k' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
      // 某些环境 indexedDB.open 直接 throw（禁用）
      setTimeout(() => { try { if (req.readyState === 'pending') resolve(null); } catch (e) {} }, 3000);
    });
  }
  // 统一事务封装：resolve({ ok, value })；IDB 不可用或异常 → ok:false（调用方据此记诊断）
  function idbTx(store, mode, run) {
    return new Promise(resolve => {
      if (!idb) return resolve({ ok: false, value: undefined });
      try {
        const tx = idb.transaction(store, mode);
        let value;
        const rq = run(tx.objectStore(store));
        if (rq) rq.onsuccess = () => { value = rq.result; };
        tx.oncomplete = () => resolve({ ok: true, value });
        tx.onerror = () => resolve({ ok: false, value: undefined });
        tx.onabort = () => resolve({ ok: false, value: undefined });
      } catch (e) { resolve({ ok: false, value: undefined }); }
    });
  }
  function idbAll() { return idbTx(STORE_CACHE, 'readonly', s => s.getAll()).then(r => r.value || []); }
  function idbPut(rec) { return idbTx(STORE_CACHE, 'readwrite', s => s.put(rec)).then(r => r.ok); }
  function idbDelete(id) { return idbTx(STORE_CACHE, 'readwrite', s => s.delete(id)).then(r => r.ok); }
  function idbAllKV() { return idbTx(STORE_KV, 'readonly', s => s.getAll()).then(r => r.value || []); }
  function idbClearStore(store) { return idbTx(store, 'readwrite', s => s.clear()).then(r => r.ok); }

  // 启动时调用（页面每次 loadNews 都会调，必须幂等）：打开 IDB → 全量载入镜像。
  // 已初始化过则直接返回，否则重复调用会重开 IDB 连接。
  let storageReady = null;   // initStorage 的 Promise（进行中/已完成），幂等用
  function initStorage() {
    if (storageReady) return storageReady;
    storageReady = doInitStorage();
    return storageReady;
  }
  async function doInitStorage() {
    idb = await idbOpen();
    if (idb) {
      diag.storage = 'idb';
      const all = await idbAll();
      for (const rec of all) {
        // v 不符（旧结构）或空条目记录：不进镜像，交由下次抓取重建
        if (rec && rec.id && rec.v === SCHEMA_VERSION && Array.isArray(rec.items) && rec.items.length) mirror.set(rec.id, rec);
      }
      const kvs = await idbAllKV();
      for (const rec of kvs) {
        if (rec && typeof rec.k === 'string') kvMirror.set(rec.k, rec.v);
      }
    } else {
      diag.storage = 'mem';   // IndexedDB 不可用：纯内存模式（本次会话有效，关闭即失）
      console.warn('[news] IndexedDB 不可用，已切换为内存模式：缓存与设置不会持久化');
    }
    purgeLegacyLocalStorage();   // 历史 localStorage 数据：不迁移，直接删除（需 kv 载入后判断标记）
    ensureSeenIndex();           // 首见索引：首次启用时按现有缓存推定，之后由 saveCache 逐条登记
    return diag.storage;
  }

  // 一次性清理：删除历史上写入 localStorage 的本看板数据（新闻缓存 / 设置 / 收藏 / 游标）。
  // 2026-09-03 起全部改存 IndexedDB，旧数据不迁移 —— 清除可避免残留占位与"读到旧值"。
  // 仅删本看板前缀（news_* / shhj_*），不动其他页面写入的 localStorage 数据。
  function purgeLegacyLocalStorage() {
    try {
      const ls = global.localStorage;
      if (!ls) return;
      const keys = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k && (k.indexOf('news_') === 0 || k.indexOf('shhj_') === 0)) keys.push(k);
      }
      for (const k of keys) ls.removeItem(k);
      if (keys.length) console.info('[news] 已清除 localStorage 历史数据 ' + keys.length + ' 项（现全部存 IndexedDB）');
    } catch (e) {}
  }

  // ==================== 缓存（对外同步接口，底层为内存镜像） ====================
  function loadCache(id) {
    const def = REG.get(id);
    if (def && def.parent) return null;   // 块派生源无独立缓存（数据来自父源一次抓取）
    const o = mirror.get(id);
    if (!o) return null;
    if (o.v !== SCHEMA_VERSION) { dropCache(id); return null; }   // 结构版本不符 → 丢弃（旧记录）
    if (!Array.isArray(o.items) || !o.items.length) return null;  // 空条目：仅"探测过"的记录，不算有缓存
    // 保质期：按源可覆盖（def.cacheMaxAgeMs，如沪环公文半年=180 天），默认全局 180 天
    const maxAge = (def && def.cacheMaxAgeMs > 0) ? def.cacheMaxAgeMs : WINDOW.CACHE_MAX_AGE_MS;
    if (Date.now() - o.ts > maxAge) { dropCache(id); return null; }   // 超期即删：避免统计虚高、死缓存长期占位
    // 旧缓存（标题带 HTML 实体 / 未按日期排序）就地规范化：首屏直接用缓存也能立即生效，
    // 不必等下一次联网重抓。WeakSet 标记避免每次读都重复排序
    if (!normalizedCache.has(o)) {
      o.items = normalizeItems(o.items);
      normalizedCache.add(o);
    }
    return o;
  }
  // 删除缓存（镜像 + 落盘）：过期、结构不符、主动清理统一走这里
  function dropCache(id) {
    mirror.delete(id);
    if (idb) idbDelete(id);
  }
  // 距下一次允许联网刷新的剩余毫秒（0 = 已到期，下次加载页面即联网）：渲染层 tooltip 用。
  // 间隔口径与 fetchItems 完全一致（def.refreshHours 覆盖 + 12h 硬上限钳制）
  function nextRefreshInMs(id) {
    const def = REG.get(id);
    const o = mirror.get(id);
    if (!def || !o || !o.ts) return 0;
    const maxMs = (WINDOW.REFRESH_MAX_HOURS > 0) ? WINDOW.REFRESH_MAX_HOURS * 3600000 : Infinity;
    const intervalMs = Math.min((def.refreshHours > 0) ? def.refreshHours * 3600000 : WINDOW.REFRESH_INTERVAL_MS, maxMs);
    return Math.max(0, intervalMs - (Date.now() - o.ts));
  }
  // 最近一次「成功联网」时间戳（含"抓到了但无更新"的空探测）：供底部「上次成功获取」显示。
  // 与 loadCache 的区别：空条目记录也算一次成功联网，只是没有内容可展示
  function lastOkTs(id) {
    const o = mirror.get(id);
    if (!o || o.v !== SCHEMA_VERSION) return 0;
    return o.ts || 0;
  }
  // 写缓存。返回 Promise<boolean>（落盘是否成功），调用方可 await 确保写完。
  // 旧记录的 meta（proxy / pages 等）默认保留，meta 里显式传的同名字段覆盖之；
  // opts.keepItems = true：只刷新 meta 与 ts，沿用旧条目（用于"抓到了但解析为空"的场景）
  function saveCache(id, items, meta, opts) {
    const def = REG.get(id);
    if (def && def.parent) return Promise.resolve(false);   // 块派生源不落缓存（只存父源一份）
    const prev = mirror.get(id) || {};
    const keepItems = !!(opts && opts.keepItems);
    // 写入前统一规范化（标题实体解码 + 日期倒序）：页面 A（shhj_all）等独立页自行抓取后
    // 直接调 saveCache，同样保证落缓存的数据与主页渲染口径一致；keepItems 时沿用旧条目
    //（旧条目已在 loadCache 规范化）
    const finalItems = (keepItems && Array.isArray(prev.items) && prev.items.length) ? prev.items : normalizeItems(items);
    const m = {};
    for (const k in (meta || {})) if (meta[k] !== undefined && meta[k] !== null) m[k] = meta[k];
    const rec = Object.assign({}, prev, m, { id, ts: Date.now(), v: SCHEMA_VERSION, items: finalItems });
    // 1) 先更新内存镜像：立即可读，渲染层同步拿到
    mirror.set(id, rec);
    delete diag.writeErrors[id];
    // 首见登记（2026-11-23）：本次真正入库的条目里，索引中还没有的记为「现在」→ 归入「今天更新」。
    // keepItems（抓到了却解析为空、沿用旧条目）不是新入库，跳过，否则会把旧条目误标成今天新增。
    // 所有写入路径（主页 fetchItems、公文页 A 的翻页 saveCache）都经过这里，登记口径唯一
    if (!keepItems) markSeen(finalItems);
    // 2) 异步落盘（IndexedDB 整条写入，容量不再是瓶颈）
    if (!idb) {
      diag.writeErrors[id] = 'IndexedDB 不可用（内存模式，缓存不会保留）';
      return Promise.resolve(false);
    }
    return idbPut(rec).then(ok => {
      if (!ok) diag.writeErrors[id] = 'IndexedDB 写入失败';
      return ok;
    });
  }
  function clearCache(id) {
    mirror.delete(id);
    if (!idb) return Promise.resolve(true);
    return idbDelete(id);   // 返回 Promise：等待 IndexedDB 真正删除完成
  }
  // 清除全部本地数据：caches 表全清 + kv 表全清（缓存 + 设置 + 收藏 + 游标）。
  // 异步：等 IndexedDB 删除落盘后再返回 —— 否则刚清除就打开页面 A 会读到尚未删掉的旧缓存。
  // 用整表 clear 而非逐 id 删：连已注销的旧源残留记录一并清干净。
  function clearAllCache() {
    mirror.clear();
    kvMirror.clear();
    if (!idb) return Promise.resolve(true);
    return Promise.all([idbClearStore(STORE_CACHE), idbClearStore(STORE_KV)]).then(rs => rs.every(Boolean));
  }

  // ==================== 条目「本地首见」索引（2026-11-23） ====================
  // 用途：「🔥 最新」栏区分「今天更新的」与「以前的东西」，中间画一条灰色分界线。
  // 口径（用户明确）：按条目在本机「首次入库」的时刻判定，不是文章发布日期（今天 ≠ 文章今天发的）。
  //   同一自然日内反复刷新，分界位置恒定 —— 首见时刻登记一次后永不更新，跨 0 点后自然归入旧区。
  // 写入：saveCache 时把本次入库条目里「索引中还没有的」记为当前时刻；已存在的一律不覆写。
  // 存储：kv 键 news_seen_idx = { v:1, t:{ [条目key]: 毫秒时间戳 } }，key 与已读标记同口径（见 itemKeyOf）。
  const SEEN_KEY = 'news_seen_idx';
  const SEEN_VERSION = 1;
  const SEEN_MAX = 4000;        // 记录上限（超出按时间删最旧）：单源最多 20 条 × 源数 + 历史余量
  const SEEN_KEEP_DAYS = 90;    // 保留天数：最新栏窗口 30 天，90 天足够覆盖且不无限膨胀
  // 条目定位键：真实链接优先，无链接回退标题 —— 与「🔥 最新」去重、已读标记同一口径，
  // 保证登记时的 key 与渲染时判断用的 key 完全一致（否则分界线位置会错乱）
  function itemKeyOf(item) {
    if (!item) return '';
    if (item.key) return item.key;
    if (item.url) return item.url;
    const t = String(item.title == null ? '' : item.title).trim();
    return t ? 't:' + t : '';
  }
  function seenIndex() {
    const o = kvMirror.get(SEEN_KEY);
    return (o && o.v === SEEN_VERSION && o.t && typeof o.t === 'object') ? o.t : null;
  }
  // 只读快照（渲染层判断「今天新增」用）：索引不存在时返回空对象
  function seenMap() { return Object.assign({}, seenIndex() || {}); }
  // 登记新条目：已在索引中的不覆盖 —— 首见时刻恒定，是「同一天内刷新位置不变」的前提。
  // 没有新增条目不落盘（多数刷新如此），避免每次刷新重写整份索引
  function markSeen(items, whenTs) {
    if (!Array.isArray(items) || !items.length) return false;
    const target = seenIndex() || {};
    const now = whenTs || Date.now();
    let added = 0;
    for (const it of items) {
      const k = itemKeyOf(it);
      if (!k || target[k]) continue;
      target[k] = now;
      added++;
    }
    if (!added) return false;
    // 清理：先按保留天数删过期，再按上限删最旧（仅在有新条目时执行，频率低）
    const minTs = now - SEEN_KEEP_DAYS * 86400000;
    for (const k of Object.keys(target)) if (target[k] < minTs) delete target[k];
    const left = Object.keys(target);
    if (left.length > SEEN_MAX) {
      left.sort((a, b) => target[a] - target[b]);
      for (const k of left.slice(0, left.length - SEEN_MAX)) delete target[k];
    }
    setKV(SEEN_KEY, { v: SEEN_VERSION, t: target });
    return true;
  }
  // 首次启用本功能（索引尚未建立）：按现有缓存推定，避免升级当天把整屏老条目误标成「今日更新」。
  // 推定规则（有依据，不伪造时刻）：
  //   · 缓存抓取时间早于今天 0 点 → 这批条目今天之前就在本机了，记该抓取时间（旧）；
  //   · 缓存是今天抓的、无法区分首批新旧 → 只有源站日期也落在今天及以后才算今日新增，
  //     其余记为「今天 0 点前 1 毫秒」（旧），宁可漏判也不虚增。
  function ensureSeenIndex() {
    if (seenIndex()) return;
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const todayStart = t0.getTime();
    const map = {};
    for (const rec of mirror.values()) {
      if (!rec || !Array.isArray(rec.items)) continue;
      const cacheToday = (rec.ts || 0) >= todayStart;
      for (const it of rec.items) {
        const k = itemKeyOf(it);
        if (!k || map[k]) continue;
        if (!cacheToday) map[k] = rec.ts || 1;
        else map[k] = (dateTs(freshDateOf(it)) >= todayStart) ? (rec.ts || Date.now()) : (todayStart - 1);
      }
    }
    setKV(SEEN_KEY, { v: SEEN_VERSION, t: map });
  }

  // ==================== KV 存储（设置 / 收藏 / 游标，存 kv 表） ====================
  // initStorage 后为纯同步读（内存镜像）；写为「先镜像后落盘」，返回 Promise。
  function getKV(k, def) { return kvMirror.has(k) ? kvMirror.get(k) : def; }
  function setKV(k, v) {
    if (v === undefined) return delKV(k);
    kvMirror.set(k, v);
    if (!idb) return Promise.resolve(false);
    return idbTx(STORE_KV, 'readwrite', s => s.put({ k, v })).then(r => r.ok);
  }
  function delKV(k) {
    kvMirror.delete(k);
    if (!idb) return Promise.resolve(true);
    return idbTx(STORE_KV, 'readwrite', s => s.delete(k)).then(r => r.ok);
  }

  // ==================== CORS 代理（按序尝试，任一成功即用） ====================
  // 2026-11-11 实测移除全部 5 个公共代理（走系统代理即浏览器真实路径，4 轮复测）：
  //   cors.sh 连接层失败（CONNECT 502）；codetabs / allorigins 服务故障（Cloudflare 522、400 空响应）；
  //   cors.eu.org 持续 429 限流页；cors.lol 对政府站点 0/6 全败（429），无可用性。
  // 现仅剩本地代理一条联网路径：未启动时各源快速失败并回退本地缓存。
  const PROXIES = [
    // 本地 C# CORS 代理（独立项目 cors本地代理-CSharp：D:/OneDrive资料库/30_代码项目/cors本地代理-CSharp/，已设开机自启）—— 唯一代理。支持并发+失败自动重试+指数退避，
    // 政府站无反爬（实测沪环 POST/税务 POST 均 200）。本地代理内部已重试，故此处超时放宽到 25s。
    { name: 'local', build: u => 'http://127.0.0.1:8999/?url=' + encodeURIComponent(u) }
  ];

  // ==================== 统一抓取链路 ====================
  // 代理遍历顺序：从 preferred（首选代理下标）开始，其余代理按定义顺序兜底。
  // 首个代理失败时才回退到其他代理 —— 并发抓取时把压力按源分散到不同代理上，
  // 避免所有源同时打爆同一个首选代理而触发限流/封禁。
  function proxyOrder(preferred) {
    const n = PROXIES.length;
    const order = [];
    for (let i = 0; i < n; i++) order.push((preferred + i) % n);
    // 本地代理在线时永远排第一：自家代理无配额/限流，最可靠（当前它是唯一代理，
    // order 恒为 [0]；此防御逻辑保留，未来若加回公共代理仍生效）
    if (localProxyAlive && order[0] !== 0) {
      const i = order.indexOf(0);
      if (i > 0) { order.splice(i, 1); order.unshift(0); }
    }
    return order;
  }
  // 本地代理存活探测：开机先 ping 一次（fetch 到本地拒绝即失败），成功后缓存 alive 标志
  //（fetchViaProxy 每次调用检查该标志；未启动时立即跳过 local 不等待超时）。
  // 2026-09-08：不再「会话内只探一次」—— 先开看板后开 bat 是常见操作，探测失败时
  // 每 60s 重探一次，bat 启动后最多 1 分钟自动接上本地代理，无需刷新页面
  // 当前各源正在尝试的代理（「⏳ 抓取中」tooltip 显示用）：sourceId -> 代理名
  const activeProxies = new Map();
  let onProxyChange = null;   // 渲染层注册的回调 (sourceId, proxyName)：代理切换时通知 UI 刷新
  function setOnProxyChange(fn) { onProxyChange = typeof fn === 'function' ? fn : null; }

  let localProxyAlive = false;
  let lastProbeAt = 0;          // 上次探测时间戳：成功后不再探；失败后 60s 内不重复探
  const PROBE_RETRY_MS = 60 * 1000;
  async function probeLocalProxy() {
    lastProbeAt = Date.now();
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1500);   // 纯本地往返，1.5s 足够
      try {
        // 探测代理本地健康检查端点 /healthz：纯本地立即响应，不依赖外网。
        // 2026-09-08 修复：旧方案经代理 HEAD example.com，外网慢时（实测 4.2s）前端 1.2s
        // 即放弃 → 误判本地代理不在线 → 60s 内全部源跳过本地代理（bat 收不到请求的直接根因）
        const r = await fetch('http://127.0.0.1:8999/healthz', { cache: 'no-store', signal: ac.signal });
        localProxyAlive = r.status < 500;   // 旧版代理无此端点返回 404，仍视为存活（兼容）
      } finally { clearTimeout(t); }
    } catch (e) { localProxyAlive = false; }
    return localProxyAlive;
  }
  // 进行中的探测 Promise：并发源共享等待同一结果 —— 否则首个源探测尚未完成时，
  // 并发启动的其他源读到 alive=false 会误判本地代理不在线而直接跳去公共代理。
  // 并发竞态实况：6 个代理桶里除首个外的 5 个全部绕过本地代理，正是「开着 bat
  // 却提示没开本地代理 / cmd 里看不到请求（含 POST 链接）」的根因（2026-09-08 修复）
  let _probing = null;
  function probeLocalProxyOnce() {
    if (!_probing) _probing = probeLocalProxy().finally(() => { _probing = null; });
    return _probing;
  }
  // 是否需要（重新）探测：代理不在线 且 距上次探测已超 60s
  function shouldProbeLocal() {
    return typeof probeLocalProxy === 'function' && !localProxyAlive && (Date.now() - lastProbeAt > PROBE_RETRY_MS);
  }
  // 返回: { txt: 响应文本, proxy: 成功代理下标 }（成功）；null（所有代理失败）
  async function fetchViaProxy(target, opts, preferred) {
    const minLen = (opts && opts.minLen) || 200;
    const timeout = (opts && opts.timeout) || 25000;   // 默认 25s/代理：本地代理内部已带重试+60s 上限，放宽避免误杀慢源
    const method = (opts && opts.method) || 'GET';
    const body = (opts && opts.body) || null;
    const onProxy = (opts && opts.onProxy) || null;    // 每次切换代理时上报（「抓取中」tooltip 显示用）
    const start = (typeof preferred === 'number' && preferred >= 0) ? preferred : 0;
    let timeoutMs = timeout;   // 自适应超时：超时失败一次后自动加长（慢源需要更久，见下方 catch）
    for (const idx of proxyOrder(start)) {
      const p = PROXIES[idx];
      // 本地代理快速跳过：未启动时 ping 不到立即结束本源尝试，不白等 25s
      if (p.name === 'local' && !localProxyAlive) {
        console.warn('[news] 本地代理未启动（cors本地代理-CSharp，已设开机自启；请检查托盘图标），本源本轮不联网，回退本地缓存');
        continue;
      }
      // 本地代理内部已带重试+指数退避（最坏 35s+），单独放宽到 40s：stats.gov.cn 实测偶发 10s+ 慢响应，
      // 若仍按 25s 截断会导致前端放弃本地尚未返回的成功响应、本源本轮抓取失败
      const t = (p.name === 'local') ? Math.max(timeoutMs, 40000) : timeoutMs;
      if (onProxy) { try { onProxy(p.name); } catch (e) {} }
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), t);
        const init = { cache: 'no-store', method, signal: ac.signal };
        if (method === 'POST') {
          init.headers = { 'Content-Type': 'application/json;charset=UTF-8' };
          init.body = body;
        }
        try {
          const r = await fetch(p.build(target), init);
          if (!r.ok) { console.warn('[news] 代理 ' + p.name + ' HTTP ' + r.status); continue; }
          const txt = await r.text();
          if (txt && txt.length > minLen) return { txt, proxy: idx };
          console.warn('[news] 代理 ' + p.name + ' 返回内容过短');
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        console.warn('[news] 代理 ' + p.name + ' 失败: ' + e.message);
        // 超时失败 → 下一个代理自动加长超时（×1.5，封顶 90s）：部分慢源单个代理 25s 确实不够，
        // 多次超时说明源站整体就慢，加长后再试而不是反复在同样长度上撞墙
        if (e && e.name === 'AbortError' && timeoutMs < 90000) {
          timeoutMs = Math.min(90000, Math.round(timeoutMs * 1.5));
        }
      }
    }
    return null;
  }

  // ============ 增量分页抓取（def.paged = { pageSize, maxPages } 选用） ============
  // 前提：接口与缓存均按日期倒序。从 pageNo=1 逐页抓，某页出现缓存里已有的条目
  // （url/title 匹配）即只取该页「新前缀」并停止翻页 —— 新条目少时只传一小页，
  // 不再重复传输旧数据；新前缀 + 缓存合并去重 = 完整视图。缓存为空（首跑）时
  // 抓满 maxPages 页保证首跑量。返回 { items: null=网络全失败 | 数组, bytes, proxy }
  //
  // 【2026-08-25 修复】源接口并非严格按日期倒序（实测第 1 页出现 08-17/08-17/08-21 乱序），
  // 若用「第一个重叠即 break」会把页首已缓存条目之后混排的新条（如 08-21 沪环大气、08-20 沪环规）
  // 一并丢弃。改为「连续重叠计数」：页内遇到已缓存条目不立即停，连续 ≥3 条已缓存才认为到达
  // 旧数据区（仍只保留其前的新条）；已缓存条目中间夹着的新条也会被收集，不再丢新数据。
  async function fetchPaged(def, preferred, cachedItems, cachedPages, reportProxy) {
    const known = new Set((cachedItems || []).map(it => it.url || it.title));
    const pageSize = def.paged.pageSize || 30;
    const method = def.method || 'GET';
    const fresh = [];
    let bytes = 0;
    let gotRaw = false;
    let lastProxy = -1;
    const knownPages = new Set((cachedPages || []).map(String));   // 已翻页记录：'year:page'

    // ---- 年份列表：'auto' 时从原站 index 页面 <option value="20xx"> 自动提取 ----
    let years = def.paged.years;
    if (years === 'auto' || !years) {
      years = await fetchYearList(def, preferred, reportProxy);
      if (!years || !years.length) years = defaultYears();   // 提取失败回退今年~2021
    }
    // 当前年在前（最新优先），去重
    years = Array.from(new Set(years)).sort((a, b) => b - a);
    // currentOnly（主页模式）：只抓当年 —— 头几页 + 当年随机 1 页，历年不动
    if (def.paged.currentOnly) years = [String(new Date().getFullYear())];

    // 每年：固定第 1 页（最新 10 条）+ 随机 1 页（该年 2..maxPages，权重靠前、避免重复已翻页）
    const maxPages = Math.max(def.paged.maxPages || 17, 2);
    for (const year of years) {
      const pagesToFetch = [1];
      // 随机候选：该年 2..maxPages 且未翻过
      const candidates = [];
      for (let p = 2; p <= maxPages; p++) {
        if (knownPages.has(year + ':' + p)) continue;
        candidates.push(p);
      }
      if (candidates.length) {
        // 权重 w = 1/(p*p)：页码越小权重越大（越靠前越优先）
        const weights = candidates.map(p => 1 / (p * p));
        const total = weights.reduce((a, b) => a + b, 0);
        let r = Math.random() * total;
        let picked = candidates[candidates.length - 1];
        for (let i = 0; i < candidates.length; i++) {
          r -= weights[i];
          if (r <= 0) { picked = candidates[i]; break; }
        }
        pagesToFetch.push(picked);
      }
      for (const pageNo of pagesToFetch) {
        const body = JSON.stringify(Object.assign({}, def.body, { pageNo, pageSize, documentPublishYear: year }));
        const r = await fetchViaProxy(def.list, { method, body, onProxy: reportProxy }, preferred);
        if (!r) continue;                    // 该页失败：跳过（fetchViaProxy 已试全部代理）
        gotRaw = true;
        lastProxy = r.proxy;
        bytes += r.txt.length;
        const pageItems = def.parse(r.txt, def) || [];
        for (const it of pageItems) {
          if (!known.has(it.url || it.title)) { fresh.push(it); known.add(it.url || it.title); }
        }
        knownPages.add(year + ':' + pageNo);
      }
    }
    if (!gotRaw) return { items: null, bytes: 0, proxy: -1 };
    // 新条在前、缓存随后，按 url/title 去重，截断到 itemLimit
    const seen = new Set();
    const merged = [];
    for (const it of fresh.concat(cachedItems || [])) {
      const k = it.url || it.title;
      if (!k || seen.has(k)) continue;
      seen.add(k);
      merged.push(it);
    }
    // 规范化（标题解码 + 日期倒序）后再截断：保证截断留下的是最新条目，缓存顺序也统一为时间倒序
    return { items: normalizeItems(merged).slice(0, def.itemLimit || WINDOW.SOURCE_ITEM_LIMIT), bytes, proxy: lastProxy, pages: Array.from(knownPages) };
  }

  // 从原站 index 页面提取年份下拉（<option value="20xx">），自动匹配不硬编码。
  // 公开 API：页面 A「加载更多」按年翻页时复用同一份年份列表逻辑。
  async function fetchYearList(def, preferred, reportProxy) {
    try {
      const r = await fetchViaProxy(def.url, { method: 'GET', onProxy: reportProxy }, preferred);
      if (!r) return null;
      const m = r.txt.match(/<option[^>]*value="(20\d\d)"[^>]*>/g) || [];
      const years = [];
      for (const tag of m) {
        const v = /value="(20\d\d)"/.exec(tag);
        if (v) years.push(v[1]);
      }
      if (years.length) return Array.from(new Set(years));
    } catch (e) { /* 忽略，走回退 */ }
    return null;
  }
  // 回退：今年 ~ 2021（原站最早 2021；接口 2020 为 0 条）
  async function fetchYearListPublic(def, preferred) {
    const years = await fetchYearList(def, preferred);
    return (years && years.length) ? years : defaultYears();
  }
  // 回退：今年 ~ 2021（原站最早 2021；接口 2020 为 0 条）
  function defaultYears() {
    const now = new Date().getFullYear();
    const out = [];
    for (let y = now; y >= 2021; y--) out.push(String(y));
    return out;
  }
  // force=true 忽略刷新间隔强制联网；否则在间隔内（默认 1h，低频源可用 def.refreshHours 覆盖）直接复用缓存
  // 返回: { items: 数组, live: bool }  live=true 本次真联网抓到 / false 间隔内缓存复用（未联网）
  //        null（网络失败，调用方回退缓存）
  // 附加字段：emptyProbe=true 表示本次真联网但解析为空（沿用旧条目，仅刷新探测时间戳）
  // 块派生源永不联网：同 URL 同接口的父源只抓一次，块在呈现层按 filter 拆分
  async function fetchItems(def, force, preferred) {
    if (def && def.parent) {
      const pc = loadCache(def.parent);
      return pc ? { items: pc.items.filter(def.filter || (() => true)), live: false } : null;
    }
    // 首次联网前探测本地代理：代理不在线时每 60s 重探一次（bat 后启动也能自动接上）；
    // 有探测在途（其他并发源发起的）则共享等待同一结果，避免 alive 未定时抢跑跳过本地代理
    if (shouldProbeLocal() || _probing) await probeLocalProxyOnce();
    const c = loadCache(def.id);
    delete diag.writeErrors[def.id];   // 新一轮开始：清掉上一轮残留的写入错误，避免状态误报
    // 刷新间隔：低频源（如土壤类月更、公文类低频）用 def.refreshHours 覆盖默认 1 小时，
    // 间隔内刷新直接复用缓存不联网 —— 数据源本身更新频率低，没必要每次打开都重新抓
    // 硬上限：任何源最长 12h（WINDOW.REFRESH_MAX_HOURS），超出一律钳制，防止长期不刷新
    const maxMs = (WINDOW.REFRESH_MAX_HOURS > 0) ? WINDOW.REFRESH_MAX_HOURS * 3600000 : Infinity;
    const intervalMs = Math.min((def.refreshHours > 0) ? def.refreshHours * 3600000 : WINDOW.REFRESH_INTERVAL_MS, maxMs);
    if (!force && c && (Date.now() - c.ts <= intervalMs)) return { items: c.items, live: false };
    // sticky proxy：优先沿用缓存里记录的上轮成功代理下标（有 < PROXIES.length 边界保护；
    // 当前仅剩本地代理时下标恒为 0，等于无操作 —— 逻辑保留，未来加回公共代理时仍生效）
    if (c && Number.isInteger(c.proxy) && c.proxy >= 0 && c.proxy < PROXIES.length) preferred = c.proxy;
    const t0 = Date.now();
    let items;
    let bytes = 0;
    let usedProxy = -1;
    let pagedPages = null;
    // 当前源正在用哪个代理（实时上报给渲染层做「抓取中」tooltip）
    const reportProxy = n => {
      activeProxies.set(def.id, n);
      if (onProxyChange) { try { onProxyChange(def.id, n); } catch (e) {} }
    };
    if (def.paged) {
      const r = await fetchPaged(def, preferred, c && c.items, c && c.pages, reportProxy);
      if (r && r.pages) {
        // 已翻页记录合并（避免随机页重复翻已翻过的页）
        const mergedPages = Array.from(new Set((c && c.pages || []).concat(r.pages))).sort((a, b) => a - b);
        r.pages = mergedPages;
      }
      items = r.items;
      bytes = r.bytes;
      usedProxy = r.proxy;
      if (r.pages) pagedPages = r.pages;   // 本次已翻页记录（含历史合并）
    } else if (def.fetchMulti) {
      // 通用批量抓取口子：源自定义多请求策略（API 分页 / 翻页 / 多端点），框架不感知具体形态。
      // 源收到 fetchViaProxy（代理链请求函数）与 cachedItems（增量重叠判断用），
      // 返回 { items: 完整条目列表（新条目+缓存合并去重排序由源负责）, bytes, proxy }；
      // 失败返回 null → 走下方缓存兜底。itemLimit=Infinity 表示不截断（有多少存多少）。
      const r = await def.fetchMulti({ fetchViaProxy, cachedItems: (c && c.items) || [], preferred, reportProxy });
      if (r) {
        // 先规范化（标题解码 + 日期倒序）再按上限截断，保证留下的是最新条目
        items = normalizeItems(r.items || []).slice(0, def.itemLimit || WINDOW.SOURCE_ITEM_LIMIT);
        bytes = r.bytes || 0;
        usedProxy = Number.isInteger(r.proxy) ? r.proxy : -1;
      }
    } else {
      const method = def.method || 'GET';
      const body = method === 'POST' ? JSON.stringify(def.body || {}) : null;
      // fetchViaProxy 内部已按序遍历全部代理，此处不再整体重试一遍 ——
      // 外层重复调用会把失败源的请求数翻倍，挤占公共代理配额并殃及后续源
      const r = await fetchViaProxy(def.list, { method, body, onProxy: reportProxy }, preferred);
      bytes = r ? r.txt.length : 0;
      usedProxy = r ? r.proxy : -1;
      // 先规范化（标题解码 + 日期倒序）再按上限截断：源站置顶条目（日期较旧却排首条）会归位，
      // 标题里的 &#160; / &amp; 等 HTML 实体也在此统一解码
      items = r ? normalizeItems(def.parse(r.txt, def) || []).slice(0, def.itemLimit || WINDOW.SOURCE_ITEM_LIMIT) : null;
      if (r && !items.length) {
        // 抓到了却解析为空：典型原因是大响应被代理截断/超时损坏（JSON 不完整），提示便于排查
        console.warn('[news] ' + def.id + ' 抓取成功但解析为空（raw ' + bytes + ' 字符），疑似代理截断大响应');
      }
    }
    activeProxies.delete(def.id);   // 本次联网尝试结束：清掉「正在用哪个代理」的 UI 状态
    const dur = Date.now() - t0;   // 本轮抓取耗时（含翻页）：写入缓存 meta，作下轮调度估算依据
    if (!items) return null;   // 网络/代理全失败：本轮回退缓存，下次刷新自然重试
    const meta = { dur, bytes, emptyProbe: false };
    if (usedProxy >= 0) meta.proxy = usedProxy;        // -1（未成功）不覆盖 sticky 记忆
    if (pagedPages) meta.pages = pagedPages;
    if (!items.length) {
      // 抓到了却解析为空（典型：大响应被代理截断/JSON 不完整，或源确实无新条目）。
      // 语义上这是一次「成功联网」：沿用旧条目不动，仅刷新探测时间戳，
      // 避免 ts 不推进导致每轮都重抓、状态长期显示失败
      meta.emptyProbe = true;
      await saveCache(def.id, items, meta, { keepItems: true });
      return { items, live: true, emptyProbe: true };
    }
    await saveCache(def.id, items, meta);
    return { items, live: true };
  }

  // ==================== 条目规范化（各源解析器输出的统一后处理） ====================
  // 1) 标题实体解码：政府站列表页标题常带 HTML 实体（NIFD 的「&#160;」不换行空格、&amp;、&quot;）
  //    或高亮标签（<em>），直接展示会露出 &#160; 这类原始实体 → 统一剥标签 + 解码 + 压缩空白。
  // 2) 日期倒序：源站列表并非严格按日期倒序（如央行把「金融街论坛演讲」置顶在首条，日期早于
  //    其后的 10-28 条目），各卡片此前直接沿用源站顺序 → 统一按 date 倒序稳定排序，
  //    同日条目保持源站原顺序。
  const ENTITY_MAP = {
    nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', amp: '&', lt: '<', gt: '>',
    quot: '"', apos: "'", '#39': "'", mdash: '—', ndash: '–', hellip: '…',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', bull: '•',
    times: '×', divide: '÷', plusmn: '±', deg: '°', copy: '©', reg: '®',
    trade: '™', frac12: '½', sup2: '²', sup3: '³', laquo: '«', raquo: '»'
  };
  // HTML 实体解码（数字实体 + 常用命名实体）。单次替换不会二次解码（&amp;lt; → &lt; 字面）
  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
      .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&([a-z][a-z0-9#]*);/gi, (m, n) => {
        const k = n.toLowerCase();
        return Object.prototype.hasOwnProperty.call(ENTITY_MAP, k) ? ENTITY_MAP[k] : m;
      });
  }
  // 标题规范化：剥 HTML 标签（标签处补空格防粘连）→ 解码实体 → 不换行空格转普通空格 →
  // 压连续空白。全角空格（\u3000）保留 —— 部分源标题用它做排版分隔
  function normalizeTitle(s) {
    let t = String(s == null ? '' : s).replace(/<[^>]+>/g, ' ');
    t = decodeEntities(t);
    return t.replace(/\u00A0/g, ' ').replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  }
  // 日期 → 毫秒时间戳（排序用；无日期/非法日期返回 0，排到最后）
  function dateTs(s) {
    const m = /^(\d{4})[-/ .](\d{1,2})[-/ .](\d{1,2})/.exec((s || '').trim());
    return m ? +new Date(+m[1], +m[2] - 1, +m[3]) : 0;
  }
  // 条目规范化（返回原数组）：标题统一规范化 + 按 date 倒序稳定排序。
  // 所有进入缓存/渲染的条目都经过这里，保证各卡片与「最新」栏同一时间口径
  function normalizeItems(items) {
    if (!Array.isArray(items)) return [];
    for (const it of items) {
      if (it && typeof it.title === 'string') it.title = normalizeTitle(it.title);
    }
    return items.sort((a, b) => dateTs(b && b.date) - dateTs(a && a.date));
  }

  // ==================== 工具函数（各源解析器复用） ====================
  function absUrl(href, base, curDir) {
    if (/^https?:\/\//i.test(href)) return href;
    let h = href;
    while (h.startsWith('../')) {
      h = h.slice(3);
      if (curDir.endsWith('/')) curDir = curDir.slice(0, -1);
      curDir = curDir.slice(0, curDir.lastIndexOf('/') + 1);
    }
    if (h.startsWith('/')) {
      try { return new URL(base).origin + h; } catch (e) { return base + h; }
    }
    return curDir + h;
  }
  // 条目「新旧判断」口径（通用约定）：条目可携带可选的 firstSeen —— 源系统中首次出现/收录的日期，
  // 与显示用的 date（真实发布日期）分离。适用场景：源的列表日期与实际出现日期不一致
  // （如 reportify 的爬虫入库时间晚于发文时间）。未携带时回退 date，现有各源行为不变。
  function freshDateOf(item) {
    return (item && item.firstSeen) || (item && item.date) || '';
  }
  // ==================== 解读提示词（主页与各独立页共用，迁自 index.html 2026-10-03） ====================
  // kv 键 'news_prompts'：{ fin, yanbao, soil, huanbao, urban }。
  // 取值口径（2026-10-29 调整）：无此键才回退默认；只要存过该分类（包括空字符串）就以缓存值为准 ——
  // 空字符串代表用户主动清空，不能再回退默认，否则输入框显示空、拼接预览/复制却带默认文案，两处不一致。
  // 经济金融默认写死硬编码（2026-08-27 用户要求：清除缓存后同样恢复此默认）；
  // 券商研报默认：2026-10-03 新增（原与经济金融一致），2026-10-11 追加「思维链思考推导逻辑」，
  // 2026-10-29 再追加「标注利好利空、言语直白」，2026-11-17 追加「全文有价值的信息是什么」、
  // 「投资建议 → 投资（股票等）建议」。
  const PROMPTS_KEY = 'news_prompts';
  const DEFAULT_PROMPTS = {
    fin:   '注意，你是个关注财经金融新闻的投资者，解读中要给结论或投资建议，结论建议简洁但要有重点。',
    yanbao: '注意，你是个关注财经金融新闻的投资者，解读中要给结论或投资（股票等）建议，结论建议简洁但要有重点。有好的思维链思考推导逻辑过程也要给出，全文有价值的信息是什么。标注利好利空。言语尽可能直白让人听得懂。',
    soil:  '',
    huanbao: '',
    urban: ''
  };
  // 旧版研报默认（缓存里若仍等于这些值，说明用户没自定义过，直接采用新默认，
  // 否则"改了默认值，页面却还显示旧文案"）：
  // [0] = 2026-10-11 版（追加思维链）；[1] = 2026-10-29 版（再追加利好利空/直白）；
  // [2] = 2026-11-17 第一版（追加全文有价值信息，「投资建议」未带括号）
  const LEGACY_YANBAO_PROMPTS = [
    '注意，你是个关注财经金融新闻的投资者，解读中要给结论或投资建议，结论建议简洁但要有重点。有好的思维链思考推导逻辑过程也要给出。',
    '注意，你是个关注财经金融新闻的投资者，解读中要给结论或投资建议，结论建议简洁但要有重点。有好的思维链思考推导逻辑过程也要给出。标注利好利空。言语尽可能直白让人听得懂。',
    '注意，你是个关注财经金融新闻的投资者，解读中要给结论或投资建议，结论建议简洁但要有重点。有好的思维链思考推导逻辑过程也要给出，全文有价值的信息是什么。标注利好利空。言语尽可能直白让人听得懂。'
  ];
  function loadPrompts() {
    let saved = {};
    try { saved = getKV(PROMPTS_KEY, null) || {}; } catch (e) { saved = {}; }
    const merged = Object.assign({}, DEFAULT_PROMPTS);
    for (const k of Object.keys(DEFAULT_PROMPTS)) {
      if (typeof saved[k] !== 'string') continue;   // 无此键 → 回退默认
      if (k === 'yanbao' && LEGACY_YANBAO_PROMPTS.indexOf(saved[k]) >= 0) continue;   // 旧默认 → 用新默认
      merged[k] = saved[k];   // 缓存优先（空字符串也算用户值）
    }
    return merged;
  }
  // 只保存当前编辑的分类：未编辑的分类不落 kv，保留"跟随代码默认值"的能力
  //（旧写法把 loadPrompts 的全部结果写回，会把当时的默认值固化，后续默认更新就无法生效）
  function savePrompt(cat, value) {
    let saved = {};
    try { saved = getKV(PROMPTS_KEY, null) || {}; } catch (e) { saved = {}; }
    saved[cat] = String(value == null ? '' : value);
    return setKV(PROMPTS_KEY, saved);
  }
  function savePrompts(prompts) { setKV(PROMPTS_KEY, prompts); }

  // ============ 解读跳转目标（AI 平台注册表，2026-11-17） ============
  // 扩展性设计：新增平台只需往 AI_TARGETS 数组加一条 { id, name, url[, queryParam] }，
  // 设置区下拉选项、按钮悬停文案、跳转逻辑全部自动跟随，无需改页面代码；删除一条即从下拉消失。
  // queryParam（可选）：平台支持 URL 参数自动发送/预填提示词时填参数名（如 ChatGPT/秘塔的 'q'），
  //   跳转 URL 会带 ?<queryParam>=encodeURIComponent(拼接提示词)；剪贴板仍同时复制，双保险。
  // 未标注 queryParam 的平台：打开首页，用户手动粘贴（与原 DeepSeek 行为一致）。
  // 存储：kv 键 news_ai_target 存所选平台 id；未设置或 id 已下架 → 回退首项（DeepSeek）。
  const AI_TARGETS_KEY = 'news_ai_target';
  // 平台口径（2026-11-17 用户要求）：只收录免费平台（网页版免费可用），收费/需订阅的（ChatGPT、Gemini 等）不上
  // 带参跳转核对结论（2026-11-17 逐平台查证，勿凭印象改动）：
  //   官方原生支持——秘塔 metaso.cn/?q=（官方设默认搜索引擎的标准用法）；
  //                DeepSeek 官方参数为 q（查询词）+ autosend=1（自动发送，必需）+ search=1（联网，解读新闻链接需读原文），
  //                裸 ?q= 不触发发送；可选 thinking=1 深度思考（默认不附加，用户可页面内自开）；
  //                豆包官方为 url-action JSON 指令接口（urlTemplate 模板，小众软件论坛 2026-03 实测）。
  //   官方不支持——通义千问/Kimi/腾讯元宝/智谱清言 均为纯 SPA，裸 ?q= 无效；需浏览器装有对应油猴脚本
  //                （如 Greasy Fork 550940「给AI搜索网站添加q查询参数」）读取 ?q= 自动填入并发送；
  //                未装脚本时参数被忽略、退化为打开首页手动粘贴（剪贴板始终同步复制兜底，两种路径内容一致）。
  const AI_TARGETS = [
    { id: 'deepseek',  name: 'DeepSeek',    url: 'https://chat.deepseek.com', queryParam: 'q', extraQuery: 'autosend=1&search=1' },
    { id: 'qwen',      name: '通义千问',     url: 'https://chat.qwen.ai', queryParam: 'q' },
    { id: 'kimi',      name: 'Kimi',        url: 'https://www.kimi.com', queryParam: 'q' },
    { id: 'yuanbao',   name: '腾讯元宝',     url: 'https://yuanbao.tencent.com', queryParam: 'q' },
    { id: 'doubao',    name: '豆包',         url: 'https://www.doubao.com/chat/',
      urlTemplate: 'https://www.doubao.com/chat/url-action?action={"pluginId":"Send_Message","payload":{"text":"{prompt}"}}' },
    { id: 'chatglm',   name: '智谱清言',     url: 'https://chatglm.cn', queryParam: 'q' },
    { id: 'metaso',    name: '秘塔AI搜索',   url: 'https://metaso.cn/', queryParam: 'q' }
  ];
  // 拼接某平台的跳转 URL（主页与独立页共用，避免两处逻辑漂移）：
  // urlTemplate 优先（豆包等特殊接口，{prompt} 占位符替换为编码后的提示词）；
  // 否则按 queryParam 拼接，extraQuery（如 DeepSeek autosend=1&search=1）追加在最后。
  function buildAITargetUrl(target, prompt) {
    if (target.urlTemplate) return target.urlTemplate.replace('{prompt}', encodeURIComponent(prompt));
    if (target.queryParam) {
      let u = target.url + (target.url.includes('?') ? '&' : '?') + target.queryParam + '=' + encodeURIComponent(prompt);
      if (target.extraQuery) u += '&' + target.extraQuery;
      return u;
    }
    return target.url;
  }
  function loadAITarget() {
    let id = '';
    try { id = String(getKV(AI_TARGETS_KEY, '') || ''); } catch (e) {}
    const hit = AI_TARGETS.find(t => t.id === id);
    return hit || AI_TARGETS[0];
  }
  function saveAITarget(id) {
    const hit = AI_TARGETS.find(t => t.id === id);
    return setKV(AI_TARGETS_KEY, hit ? hit.id : AI_TARGETS[0].id);
  }

  function normalizeDate(s) {
    if (!s) return '';
    let m = /(\d{4})\s*年\s*(\d{2})\s*月\s*(\d{2})\s*日/.exec(s);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) return m[0];
    return s.trim();
  }
  // 判断日期是否在「新」徽标天数内（2026-10-29 起可在设置区调整）：
  // 阈值存 kv 键 news_new_days（默认 WINDOW.NEW_BADGE_DAYS=3，范围 1~10），主页与公文页共用；
  // 非法值回退默认，超范围按上下限钳制（与设置区 clampInt 同口径，避免显示值与判定值不一致）
  const NEW_BADGE_KEY = 'news_new_days';
  const NEW_BADGE_MAX = 10;
  function newBadgeDays() {
    let v = NaN;
    try { v = parseInt(getKV(NEW_BADGE_KEY, WINDOW.NEW_BADGE_DAYS), 10); } catch (e) {}
    if (!isFinite(v)) return WINDOW.NEW_BADGE_DAYS;
    return Math.max(1, Math.min(NEW_BADGE_MAX, v));
  }
  function isRecent(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '');
    if (!m) return false;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // 按日历日比较（避免当天时刻影响边界）：最近 N 个日历日（含今天）标「新」
    const diffDays = Math.round((today - d) / 86400000);
    return diffDays >= 0 && diffDays <= newBadgeDays() - 1;
  }

  global.NewsRegistry = {
    register, list, get, fetchItems, loadCache, saveCache, clearCache, clearAllCache,
    fetchViaProxy, fetchYearList: fetchYearListPublic,
    // 抓取并行度（桶数）：与 PROXIES.length 解耦 —— 公共代理移除后仅剩本地代理，但它支持并发，
    // 维持 6 桶并行（每桶首选都是本地代理、桶内串行），避免全部源单桶串行拖慢整轮抓取
    PROXY_COUNT: 6,
    getActiveProxy: id => activeProxies.get(id) || null,   // 某源当前正在尝试的代理名（无则 null）
    activeProxyNames: () => Array.from(new Set(activeProxies.values())),   // 当前在用代理名集合（头部进度指示显示）
    isLocalProxyAlive: () => localProxyAlive,   // 本地代理探测结果（全失败提示区分根因用）
    setOnProxyChange,   // 渲染层注册代理切换回调 (sourceId, proxyName)，用于刷新「抓取中」tooltip
    GROUPS, GROUP, groupMeta, WINDOW,
    absUrl, normalizeDate, isRecent, freshDateOf, loadPrompts, savePrompts, savePrompt,
    AI_TARGETS, loadAITarget, saveAITarget, buildAITargetUrl,   // 解读跳转平台注册表（主页设置区 + 独立页共用）
    // 条目规范化（标题实体解码 / 日期倒序）：源解析器与独立页可直接复用
    decodeEntities, normalizeTitle, normalizeItems, dateTs,
    // 条目「本地首见」索引：「🔥 最新」栏判定「今天更新的」用（itemKeyOf 与已读标记同口径）
    itemKeyOf, seenMap,
    initStorage,   // 启动时 await 一次：装载 IndexedDB 内存镜像（页面渲染前必须调用）
    syncAllBlocks, // 组装视图前调用：按文号前缀自适应注册动态块（幂等）
    // KV 存储（设置 / 收藏 / 游标）：initStorage 后 getKV 为同步读，setKV/delKV 返回 Promise
    getKV, setKV, delKV,
    lastOkTs,          // 最近一次成功联网时间戳（含空探测）
    nextRefreshInMs,   // 距下一次允许联网刷新的剩余毫秒（0=已到期，下次加载即联网）
    // 运行时诊断：{ writeErrors, storage: 'idb'|'mem'|'pending' }（storage=缓存实际存放处）
    getDiag: () => diag,
    // 已缓存源数（内存镜像条数，与 IndexedDB 落盘一致）
    cacheKeyCount: () => mirror.size,
    // 本地缓存占用估算（字节）：按各源 items 序列化后 UTF-16 计
    cacheBytes: () => {
      let n = 0;
      for (const o of mirror.values()) if (o && Array.isArray(o.items)) n += JSON.stringify(o.items).length * 2;
      return n;
    },
    // 父源（virtual）→ 其派生块源列表；普通源返回 []。渲染层用它把「1 个数据源 → N 个块卡片」
    blocksOf: def => (def && def.virtual) ? Array.from(REG.values()).filter(s => s.parent === def.id) : []
  };
})(window);
