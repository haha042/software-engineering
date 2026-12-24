const dayMs = 86_400_000;
const chinaOffset = 8 * 3_600_000;

// 可插拔时间桶指标收集器：后续新增举报数、评价数等统计时只需追加 collector，无需改动聚合框架。
export const METRIC_COLLECTORS = Object.freeze([
  function collectOrders(db, {start, step, end}) {
    const rows = db.prepare(`
      SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket, status, count(*) AS count
      FROM orders WHERE created_at >= ? AND created_at < ?
      GROUP BY bucket, status ORDER BY bucket, status
    `).all(start, step, start, end);
    const byBucket = new Map();
    for (const row of rows) {
      if (!byBucket.has(row.bucket)) byBucket.set(row.bucket, []);
      byBucket.get(row.bucket).push(row);
    }
    return bucket => {
      const orders = byBucket.get(bucket) || [];
      return {
        orders: orders.reduce((sum, row) => sum + row.count, 0),
        orderStatuses: orders.map(({status, count}) => ({status, count}))
      };
    };
  },
  function collectUsers(db, {start, step, end}) {
    const rows = db.prepare(`
      SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket,
             count(*) AS registered, sum(certified = 1) AS certified
      FROM users WHERE role = 'student' AND created_at >= ? AND created_at < ?
      GROUP BY bucket
    `).all(start, step, start, end);
    const byBucket = new Map(rows.map(row => [row.bucket, row]));
    return bucket => {
      const users = byBucket.get(bucket);
      return {
        registered: users?.registered ?? 0,
        certified: users?.certified ?? 0
      };
    };
  },
  function collectBans(db, {start, step, end}) {
    const rows = db.prepare(`
      SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket, count(*) AS banned
      FROM audit WHERE action = 'ban_account' AND created_at >= ? AND created_at < ?
      GROUP BY bucket
    `).all(start, step, start, end);
    const byBucket = new Map(rows.map(row => [row.bucket, row.banned]));
    return bucket => ({banned: byBucket.get(bucket) ?? 0});
  },
  function collectReports(db, {start, step, end}) {
    const rows = db.prepare(`
      SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket, count(*) AS reports
      FROM reports WHERE created_at >= ? AND created_at < ?
      GROUP BY bucket
    `).all(start, step, start, end);
    const byBucket = new Map(rows.map(row => [row.bucket, row.reports]));
    return bucket => ({reports: byBucket.get(bucket) ?? 0});
  }
]);

export function summarize(db, now, period, collectors = METRIC_COLLECTORS) {
  const localDate = new Date(now + chinaOffset);
  const today = Math.floor((now + chinaOffset) / dayMs) * dayMs - chinaOffset;
  const weekly = period === 'week';
  const step = weekly ? 7 * dayMs : dayMs;
  const count = weekly ? 4 : 7;
  const current = today - (weekly ? ((localDate.getUTCDay() + 6) % 7) * dayMs : 0);
  const start = current - (count - 1) * step;
  const end = now + 1;

  const groupProducts = column => db.prepare(`
    SELECT ${column} AS name, count(*) AS count FROM products
    WHERE status <> 'draft' GROUP BY ${column} ORDER BY ${column}
  `).all();
  const readers = collectors.map(collect => collect(db, {start, step, end}));
  const buckets = Array.from({length: count}, (_, bucket) => Object.assign(
    {date: new Date(start + bucket * step + chinaOffset).toISOString().slice(0, 10)},
    ...readers.map(read => read(bucket))
  ));

  return {
    period,
    timezone: 'Asia/Shanghai',
    products: {
      statuses: groupProducts('status'),
      categories: groupProducts('category'),
      tradeTypes: groupProducts('trade_type')
    },
    buckets
  };
}
