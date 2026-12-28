'use strict';
// 表格存储 Tablestore 实现。
// 表结构（建表时只需定义主键）：主键 uid(STRING) + sk(STRING)；属性列 data(STRING,JSON)、upd(INTEGER)、srv(INTEGER)
//   sk = '#meta'  账号行，属性 hash
//   sk = 'i#<id>' 数据行，data 为条目 JSON，upd 为客户端 updatedAt（用于并发安全的 LWW），srv 为服务端写入时间（同步游标）
const TableStore = require('tablestore');
const Long = TableStore.Long;

const META_SK = '#meta';

function createOtsStore({ client, tableName }) {
  const attr = (row, name) => {
    const c = (row.attributes || []).find((a) => a.columnName === name);
    return c ? c.columnValue : undefined;
  };
  const isConditionFail = (e) => e && (e.code === 'OTSConditionCheckFail' || /ConditionCheckFail/.test(String(e.message || '')));

  return {
    async getMeta(uid) {
      const r = await client.getRow({ tableName, primaryKey: [{ uid }, { sk: META_SK }], maxVersions: 1 });
      const hash = r.row && attr(r.row, 'hash');
      return hash ? { hash } : null;
    },

    async claim(uid, hash) {
      try {
        await client.putRow({
          tableName,
          condition: new TableStore.Condition(TableStore.RowExistenceExpectation.EXPECT_NOT_EXIST, null),
          primaryKey: [{ uid }, { sk: META_SK }],
          attributeColumns: [{ hash }, { created: Long.fromNumber(Date.now()) }],
        });
        return true;
      } catch (e) {
        if (isConditionFail(e)) return false;
        throw e;
      }
    },

    // 行不存在，或已有 upd 小于新值时才写入：比较与写入在服务端原子完成
    async putItem(uid, item, srv) {
      const upd = Long.fromNumber(item.updatedAt);
      const newer = new TableStore.SingleColumnCondition('upd', upd, TableStore.ComparatorType.LESS_THAN, true);
      try {
        await client.putRow({
          tableName,
          condition: new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, newer),
          primaryKey: [{ uid }, { sk: 'i#' + item.id }],
          attributeColumns: [{ data: JSON.stringify(item) }, { upd }, { srv: Long.fromNumber(srv) }],
        });
        return true;
      } catch (e) {
        if (isConditionFail(e)) return false;
        throw e;
      }
    },

    // 通用 KV 行（登录用）：pk 写入 uid 列，内容为 data(JSON)
    async getKV(pk, sk) {
      const r = await client.getRow({ tableName, primaryKey: [{ uid: pk }, { sk }], maxVersions: 1 });
      const d = r.row && attr(r.row, 'data');
      return d ? JSON.parse(d) : null;
    },
    async putKV(pk, sk, obj) {
      await client.putRow({
        tableName, condition: new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null),
        primaryKey: [{ uid: pk }, { sk }], attributeColumns: [{ data: JSON.stringify(obj) }],
      });
    },
    async putKVIfAbsent(pk, sk, obj) {
      try {
        await client.putRow({
          tableName, condition: new TableStore.Condition(TableStore.RowExistenceExpectation.EXPECT_NOT_EXIST, null),
          primaryKey: [{ uid: pk }, { sk }], attributeColumns: [{ data: JSON.stringify(obj) }],
        });
        return true;
      } catch (e) {
        if (isConditionFail(e)) return false;
        throw e;
      }
    },

    // 单个 uid 分区内的范围扫描 + 服务端过滤；个人规划数据量小，足够
    async listSince(uid, since) {
      const items = [];
      let start = [{ uid }, { sk: 'i#' }];
      const end = [{ uid }, { sk: 'i#￿' }];
      const filter = new TableStore.SingleColumnCondition('srv', Long.fromNumber(since), TableStore.ComparatorType.GREATER_EQUAL, false);
      while (start) {
        const r = await client.getRange({
          tableName, direction: TableStore.Direction.FORWARD,
          inclusiveStartPrimaryKey: start, exclusiveEndPrimaryKey: end,
          columnFilter: filter, maxVersions: 1, limit: 1000,
        });
        for (const row of r.rows || []) {
          const data = attr(row, 'data');
          if (data) items.push(JSON.parse(data));
        }
        start = r.nextStartPrimaryKey || null;
      }
      return items;
    },
  };
}

module.exports = { createOtsStore };
