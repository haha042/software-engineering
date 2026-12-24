import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';
import {METRIC_COLLECTORS, summarize} from '../src/statistics.js';

test('运营统计：接入新增封禁计数，且支持追加自定义指标收集器', async t => {
  const now = Date.parse('2026-12-17T12:00:00+08:00');
  const app = createApp({database: ':memory:', adminPassword: 'AdminPassword123!', clock: () => now});
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => app.server.close(r)));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const client = () => ({cookie: '', csrf: ''});
  async function req(c, path, method = 'GET', body, expected = 200) {
    const r = await fetch(base + '/api' + path, {
      method,
      headers: {cookie: c.cookie, 'x-csrf-token': c.csrf, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (r.headers.get('set-cookie')) c.cookie = r.headers.get('set-cookie').split(';')[0];
    const data = await r.json();
    assert.equal(r.status, expected, JSON.stringify(data));
    if (data.csrf) c.csrf = data.csrf;
    return data;
  }

  const admin = client(), stu = client();
  await req(admin, '/login', 'POST', {username: 'admin', password: 'AdminPassword123!'});
  const created = await req(stu, '/register', 'POST', {username: 'statstu', password: 'Password123'}, 201);

  const before = await req(admin, '/admin/statistics?period=day');
  assert.equal(before.buckets.at(-1).banned, 0);

  await req(admin, '/admin/users/' + created.id + '/sanction', 'POST', {action: 'ban', reason: '验证统计封禁计数'});
  const afterDay = await req(admin, '/admin/statistics?period=day');
  assert.equal(afterDay.buckets.at(-1).banned, 1);
  assert.equal(afterDay.buckets.at(-2).banned, 0);
  const afterWeek = await req(admin, '/admin/statistics?period=week');
  assert.equal(afterWeek.buckets.at(-1).banned, 1);

  // 可扩展性：追加自定义 collector 不影响既有指标。
  const customCollector = () => () => ({customCheck: 42});
  const extended = summarize(app.db, now, 'day', [...METRIC_COLLECTORS, customCollector]);
  assert.equal(extended.buckets.at(-1).banned, 1);
  assert.equal(extended.buckets.at(-1).customCheck, 42);
});
