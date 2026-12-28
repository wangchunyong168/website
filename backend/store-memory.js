'use strict';
// 内存存储：仅用于本地测试
function createMemoryStore() {
  const metas = new Map();
  const kv = new Map();
  const rows = new Map(); // `${uid}\0${id}` -> {item, srv}
  return {
    async getMeta(uid) { return metas.get(uid) || null; },
    async claim(uid, hash) { if (metas.has(uid)) return false; metas.set(uid, { hash }); return true; },
    async putItem(uid, item, srv) {
      const k = uid + '\0' + item.id;
      const old = rows.get(k);
      if (old && old.item.updatedAt >= item.updatedAt) return false;
      rows.set(k, { item, srv });
      return true;
    },
    async getKV(pk, sk) { const v = kv.get(pk + '\0' + sk); return v ? JSON.parse(v) : null; },
    async putKV(pk, sk, obj) { kv.set(pk + '\0' + sk, JSON.stringify(obj)); },
    async putKVIfAbsent(pk, sk, obj) {
      const k = pk + '\0' + sk;
      if (kv.has(k)) return false;
      kv.set(k, JSON.stringify(obj));
      return true;
    },
    async listSince(uid, since) {
      return [...rows.entries()].filter(([k, r]) => k.startsWith(uid + '\0') && r.srv >= since).map(([, r]) => r.item);
    },
  };
}
module.exports = { createMemoryStore };
