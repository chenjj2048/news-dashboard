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
    { id: 'soil',   name: '🌱 土壤环保', cls: 'g-soil',   tag: '土壤', tagCls: 'soil' },
    { id: 'huanbao', name: '♻️ 上海市生态环境局', cls: 'g-huanbao', tag: '环保', tagCls: 'huanbao' },
    { id: 'urban',  name: '🏗️ 规划建设', cls: 'g-urban',  tag: '规划', tagCls: 'urban' }
  ];
  const GROUP = { latest: 'latest', fin: 'fin', soil: 'soil', huanbao: 'huanbao', urban: 'urban' };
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
    // 失败退避（2026-09-03）：联网失败的源按指数退避重试，避免每次刷新都把死源挨个撞一遍公共代理。
    // 第 n 次失败 → 等待 min(5min × 2^(n-1), 60min)；force=true 强制刷新可绕过退避立即重试
    BACKOFF_BASE_MS:     5 * 60 * 1000,
    BACKOFF_MAX_MS:      60 * 60 * 1000,
    NEW_BADGE_DAYS:      3,                     // 「新」红色徽标门槛：日期在最近 3 天内才标"新"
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
   *   kv     —— 键值数据  { k, v }（用户设置 / 收藏标签 / 翻页游标 / 失败退避记录）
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
  const kvMirror = new Map();            // k -> v（设置 / 收藏 / 游标 / 退避记录，内存镜像，同步读）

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
    return o;
  }
  // 删除缓存（镜像 + 落盘）：过期、结构不符、主动清理统一走这里
  function dropCache(id) {
    mirror.delete(id);
    if (idb) idbDelete(id);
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
    const finalItems = (keepItems && Array.isArray(prev.items) && prev.items.length) ? prev.items : items;
    const m = {};
    for (const k in (meta || {})) if (meta[k] !== undefined && meta[k] !== null) m[k] = meta[k];
    const rec = Object.assign({}, prev, m, { id, ts: Date.now(), v: SCHEMA_VERSION, items: finalItems });
    // 1) 先更新内存镜像：立即可读，渲染层同步拿到
    mirror.set(id, rec);
    delete diag.writeErrors[id];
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
  // 清除全部本地数据：caches 表全清 + kv 表全清（缓存 + 设置 + 收藏 + 游标 + 退避记录）。
  // 异步：等 IndexedDB 删除落盘后再返回 —— 否则刚清除就打开页面 A 会读到尚未删掉的旧缓存。
  // 用整表 clear 而非逐 id 删：连已注销的旧源残留记录一并清干净。
  function clearAllCache() {
    mirror.clear();
    kvMirror.clear();
    if (!idb) return Promise.resolve(true);
    return Promise.all([idbClearStore(STORE_CACHE), idbClearStore(STORE_KV)]).then(rs => rs.every(Boolean));
  }

  // ==================== KV 存储（设置 / 收藏 / 游标 / 退避，存 kv 表） ====================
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

  // ==================== 失败退避（连续失败的源不再每轮都撞代理） ====================
  // 记在 kv 表（键 fail:<源id>）：{ ts: 上次失败时间, count: 连续失败次数 }
  // 第 n 次失败后需等待 min(5min × 2^(n-1), 60min)；成功即清除。force=true 可绕过退避立即重试。
  const FAIL_PREFIX = 'fail:';
  function backoffMs(count) {
    const n = Math.max(1, count | 0);
    return Math.min(WINDOW.BACKOFF_BASE_MS * Math.pow(2, n - 1), WINDOW.BACKOFF_MAX_MS);
  }
  function recordFail(id) {
    const key = FAIL_PREFIX + id;
    const prev = getKV(key, null) || { ts: 0, count: 0 };
    const rec = { ts: Date.now(), count: (prev.count || 0) + 1 };
    kvMirror.set(key, rec);   // 镜像同步更新，落盘异步（失败不影响本轮退避判断）
    if (idb) idbTx(STORE_KV, 'readwrite', s => s.put({ k: key, v: rec }));
    return rec;
  }
  function clearFail(id) { delKV(FAIL_PREFIX + id); }
  function failInfo(id) { return getKV(FAIL_PREFIX + id, null); }
  // 剩余退避毫秒：0 = 不在退避期，可立即重试
  function backoffRemaining(id) {
    const f = failInfo(id);
    if (!f || !f.ts) return 0;
    const left = backoffMs(f.count) - (Date.now() - f.ts);
    return left > 0 ? left : 0;
  }

  // ==================== 公共 CORS 代理（按序尝试，任一成功即用） ====================
  // 实测（2026-08）：各政府站点对不同代理可达性差异极大 —— sthj.sh.gov.cn 仅 cors.sh 可达
  // （codetabs 522 / allorigins 500）；thingproxy 域名已失效，移除；cors.eu.org / cors.lol
  // 为 Cloudflare 前置、限流较严，放末尾兜底。配合 sticky proxy（缓存 meta.proxy 记录
  // 上轮成功代理，下轮优先）避免每轮都把死代理挨个试一遍。
  const PROXIES = [
    { name: 'cors.sh',     build: u => 'https://proxy.cors.sh/' + u },
    { name: 'codetabs',    build: u => 'https://api.codetabs.com/v1/proxy/?quest=' + encodeURIComponent(u) },
    { name: 'allorigins',  build: u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u) },
    { name: 'cors.eu.org', build: u => 'https://cors.eu.org/' + u },
    { name: 'cors.lol',    build: u => 'https://api.cors.lol/?url=' + encodeURIComponent(u) }
  ];

  // ==================== 统一抓取链路 ====================
  // 代理遍历顺序：从 preferred（首选代理下标）开始，其余代理按定义顺序兜底。
  // 首个代理失败时才回退到其他代理 —— 并发抓取时把压力按源分散到不同代理上，
  // 避免所有源同时打爆同一个首选代理而触发限流/封禁。
  function proxyOrder(preferred) {
    const n = PROXIES.length;
    const order = [];
    for (let i = 0; i < n; i++) order.push((preferred + i) % n);
    return order;
  }
  // 返回: { txt: 响应文本, proxy: 成功代理下标 }（成功）；null（所有代理失败）
  async function fetchViaProxy(target, opts, preferred) {
    const minLen = (opts && opts.minLen) || 200;
    const timeout = (opts && opts.timeout) || 8000;    // 默认 8s/代理，超时 Abort 换下一个
    const method = (opts && opts.method) || 'GET';
    const body = (opts && opts.body) || null;
    const start = (typeof preferred === 'number' && preferred >= 0) ? preferred : 0;
    for (const idx of proxyOrder(start)) {
      const p = PROXIES[idx];
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeout);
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
      } catch (e) { console.warn('[news] 代理 ' + p.name + ' 失败: ' + e.message); }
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
  async function fetchPaged(def, preferred, cachedItems, cachedPages) {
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
      years = await fetchYearList(def, preferred);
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
        const r = await fetchViaProxy(def.list, { method, body }, preferred);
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
    return { items: merged.slice(0, def.itemLimit || WINDOW.SOURCE_ITEM_LIMIT), bytes, proxy: lastProxy, pages: Array.from(knownPages) };
  }

  // 从原站 index 页面提取年份下拉（<option value="20xx">），自动匹配不硬编码。
  // 公开 API：页面 A「加载更多」按年翻页时复用同一份年份列表逻辑。
  async function fetchYearList(def, preferred) {
    try {
      const r = await fetchViaProxy(def.url, { method: 'GET' }, preferred);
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
  // force=true 忽略刷新间隔与失败退避，强制联网；否则在间隔内（默认 1h，低频源可用 def.refreshHours 覆盖）直接复用缓存
  // 返回: { items: 数组, live: bool }  live=true 本次真联网抓到 / false 间隔内缓存复用（未联网）
  //        { items: null, live: false, backoff: 剩余毫秒 }  退避期内跳过（未联网，非失败）
  //        null（网络失败，调用方回退缓存）
  // 附加字段：emptyProbe=true 表示本次真联网但解析为空（沿用旧条目，仅刷新探测时间戳）
  // 块派生源永不联网：同 URL 同接口的父源只抓一次，块在呈现层按 filter 拆分
  async function fetchItems(def, force, preferred) {
    if (def && def.parent) {
      const pc = loadCache(def.parent);
      return pc ? { items: pc.items.filter(def.filter || (() => true)), live: false } : null;
    }
    const c = loadCache(def.id);
    delete diag.writeErrors[def.id];   // 新一轮开始：清掉上一轮残留的写入错误，避免状态误报
    // 失败退避：上轮失败的源在退避期内不再联网（force 强制刷新可绕过）。
    // 避免每次刷新都把死源挨个撞一遍公共代理，挤占配额、拖慢其他源
    if (!force) {
      const left = backoffRemaining(def.id);
      if (left > 0) return { items: null, live: false, backoff: left };
    }
    // 刷新间隔：低频源（如土壤类月更、公文类低频）用 def.refreshHours 覆盖默认 1 小时，
    // 间隔内刷新直接复用缓存不联网 —— 数据源本身更新频率低，没必要每次打开都重新抓
    // 硬上限：任何源最长 12h（WINDOW.REFRESH_MAX_HOURS），超出一律钳制，防止长期不刷新
    const maxMs = (WINDOW.REFRESH_MAX_HOURS > 0) ? WINDOW.REFRESH_MAX_HOURS * 3600000 : Infinity;
    const intervalMs = Math.min((def.refreshHours > 0) ? def.refreshHours * 3600000 : WINDOW.REFRESH_INTERVAL_MS, maxMs);
    if (!force && c && (Date.now() - c.ts <= intervalMs)) return { items: c.items, live: false };
    // sticky proxy：优先沿用上轮成功的代理（政府站点对各代理可达性差异大，
    // 部分站点仅个别代理可达；沿用可避免每轮先在死代理上浪费时间/配额）
    if (c && Number.isInteger(c.proxy) && c.proxy >= 0 && c.proxy < PROXIES.length) preferred = c.proxy;
    const t0 = Date.now();
    let items;
    let bytes = 0;
    let usedProxy = -1;
    let pagedPages = null;
    if (def.paged) {
      const r = await fetchPaged(def, preferred, c && c.items, c && c.pages);
      if (r && r.pages) {
        // 已翻页记录合并（避免随机页重复翻已翻过的页）
        const mergedPages = Array.from(new Set((c && c.pages || []).concat(r.pages))).sort((a, b) => a - b);
        r.pages = mergedPages;
      }
      items = r.items;
      bytes = r.bytes;
      usedProxy = r.proxy;
      if (r.pages) pagedPages = r.pages;   // 本次已翻页记录（含历史合并）
    } else {
      const method = def.method || 'GET';
      const body = method === 'POST' ? JSON.stringify(def.body || {}) : null;
      // fetchViaProxy 内部已按序遍历全部代理，此处不再整体重试一遍 ——
      // 外层重复调用会把失败源的请求数翻倍，挤占公共代理配额并殃及后续源
      const r = await fetchViaProxy(def.list, { method, body }, preferred);
      bytes = r ? r.txt.length : 0;
      usedProxy = r ? r.proxy : -1;
      items = r ? (def.parse(r.txt, def) || []).slice(0, def.itemLimit || WINDOW.SOURCE_ITEM_LIMIT) : null;
      if (r && !items.length) {
        // 抓到了却解析为空：典型原因是大响应被代理截断/超时损坏（JSON 不完整），提示便于排查
        console.warn('[news] ' + def.id + ' 抓取成功但解析为空（raw ' + bytes + ' 字符），疑似代理截断大响应');
      }
    }
    const dur = Date.now() - t0;   // 本轮抓取耗时（含翻页）：写入缓存 meta，作下轮调度估算依据
    if (!items) { recordFail(def.id); return null; }   // 网络/代理全失败：记退避，下轮按退避期跳过
    clearFail(def.id);
    const meta = { dur, bytes, emptyProbe: false };
    if (usedProxy >= 0) meta.proxy = usedProxy;        // -1（未成功）不覆盖 sticky 记忆
    if (pagedPages) meta.pages = pagedPages;
    if (!items.length) {
      // 抓到了却解析为空（典型：大响应被代理截断/JSON 不完整，或源确实无新条目）。
      // 语义上这是一次「成功联网」：沿用旧条目不动，仅刷新探测时间戳并清空退避，
      // 避免 ts 不推进导致每轮都重抓、状态长期显示失败
      meta.emptyProbe = true;
      await saveCache(def.id, items, meta, { keepItems: true });
      return { items, live: true, emptyProbe: true };
    }
    await saveCache(def.id, items, meta);
    return { items, live: true };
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
  function normalizeDate(s) {
    if (!s) return '';
    let m = /(\d{4})\s*年\s*(\d{2})\s*月\s*(\d{2})\s*日/.exec(s);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) return m[0];
    return s.trim();
  }
  // 判断日期是否在 NEW_BADGE_DAYS 天内（「新」徽标）
  function isRecent(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '');
    if (!m) return false;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    const diff = (new Date() - d) / 86400000;
    return diff >= 0 && diff <= WINDOW.NEW_BADGE_DAYS;
  }

  global.NewsRegistry = {
    register, list, get, fetchItems, loadCache, saveCache, clearCache, clearAllCache,
    fetchViaProxy, fetchYearList: fetchYearListPublic, PROXY_COUNT: PROXIES.length,
    GROUPS, GROUP, groupMeta, WINDOW,
    absUrl, normalizeDate, isRecent,
    initStorage,   // 启动时 await 一次：装载 IndexedDB 内存镜像（页面渲染前必须调用）
    syncAllBlocks, // 组装视图前调用：按文号前缀自适应注册动态块（幂等）
    // KV 存储（设置 / 收藏 / 游标 / 退避）：initStorage 后 getKV 为同步读，setKV/delKV 返回 Promise
    getKV, setKV, delKV,
    lastOkTs,          // 最近一次成功联网时间戳（含空探测）
    backoffRemaining,  // 失败退避剩余毫秒（0 = 可重试）
    failInfo,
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
