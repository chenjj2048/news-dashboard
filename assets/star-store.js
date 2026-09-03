/* star-store.js — 收藏标签（沪环土等）共享存储（v2 单值收藏）
 * 页面 A（shhj_all.html）与主页（index.html）同源共享 IndexedDB（kv 表，键 news_star_tags）。
 * v2：常用/收藏合并为单一「收藏」概念（用户要求）。结构 { v:2, stars: { '沪环土': true, ... } }。
 * 兼容 v1：load 时若读到旧值（'常用'/'收藏' 字符串）自动统一为 true（合并，不丢用户点亮）。
 *
 * 2026-09-03：存储由 localStorage 改为 IndexedDB（Registry KV）。
 * 依赖 window.NewsRegistry（sources/registry.js，须先加载），且读取前须先 await initStorage()。
 * 读为同步（内存镜像），写为「先镜像后落盘」的异步写，调用方无需等待。
 */
(function () {
  'use strict';
  var KEY = 'news_star_tags';
  var DEFAULT_STARS = { '沪环土': true, '沪环规': true };   // 默认点亮两个
  var store = { v: 2, stars: {} };

  function load() {
    var obj = null;
    try { obj = window.NewsRegistry.getKV(KEY, null); } catch (e) { obj = null; }
    if (obj && obj.stars) {
      store = { v: 2, stars: normalize(obj.stars) };
    } else {
      store = { v: 2, stars: Object.assign({}, DEFAULT_STARS) };
      save();
    }
    return store.stars;
  }

  // v1 → v2 归一：'常用'/'收藏'/true → true（合并为一个收藏概念）
  function normalize(stars) {
    var out = {};
    for (var k in stars) {
      if (stars[k] === '常用' || stars[k] === '收藏' || stars[k] === true) out[k] = true;
    }
    return out;
  }

  function save() {
    try {
      var p = window.NewsRegistry.setKV(KEY, store);
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  function isStarred(tag) { return !!store.stars[tag]; }

  // 点亮/取消（单值收藏）
  function toggle(tag) {
    if (store.stars[tag]) delete store.stars[tag];
    else store.stars[tag] = true;
    save();
    return !!store.stars[tag];
  }

  function all() { return Object.keys(store.stars); }
  function ordered() {
    return Object.keys(store.stars).sort(function (a, b) { return a.localeCompare(b, 'zh'); });
  }

  // 移除某个已不存在的标签（自动清理）
  function prune(existing) {
    var changed = false;
    for (var k in store.stars) {
      if (existing.indexOf(k) < 0) { delete store.stars[k]; changed = true; }
    }
    if (changed) save();
  }

  // 清空（「清除全部缓存」用）：写空收藏而非删除键 —— 删键会让 load() 恢复默认收藏
  function reset() {
    store = { v: 2, stars: {} };
    save();
  }

  window.NewsStars = {
    KEY: KEY, load: load, isStarred: isStarred,
    toggle: toggle, all: all, ordered: ordered, prune: prune, reset: reset
  };
})();
