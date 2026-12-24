import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

test('管理端角标计数：仅管理员可读，准确汇总待审项并随审核实时减少', async t => {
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

  const admin = client(), stu = client(), exp = client();
  await req(admin, '/login', 'POST', {username: 'admin', password: 'AdminPassword123!'});
  await req(stu, '/register', 'POST', {username: 'badgestu', password: 'Password123'}, 201);
  await req(stu, '/login', 'POST', {username: 'badgestu', password: 'Password123'});
  const expUser = await req(exp, '/register', 'POST', {username: 'badgeexp', password: 'Password123'}, 201);

  await req(client(), '/admin/badges', 'GET', undefined, 401);
  await req(stu, '/admin/badges', 'GET', undefined, 403);
  assert.equal((await req(admin, '/admin/badges')).total, 0);

  const cat = await req(admin, '/admin/categories', 'POST', {name: '书籍教材'}, 201);
  const cert = await req(stu, '/certifications', 'POST', {realName: '测试', studentNo: 'B001'}, 201);
  app.db.prepare("UPDATE users SET status='banned',banned_until=? WHERE id=?").run(now - 1000, expUser.id);
  const b1 = await req(admin, '/admin/badges');
  assert.equal(b1.certifications, 1);
  assert.equal(b1.products, 0);
  assert.equal(b1.banExpired, 1);
  assert.equal(b1.total, 2);

  await req(admin, '/admin/certifications/' + cert.id, 'POST', {action: 'approve', offlineVerified: true});
  await req(stu, '/products', 'POST', {
    title: '待审测试书', categoryId: cat.id, condition: '九成新', description: '测试',
    tradeType: 'sale', price: 20, deliveryLocation: '北门', images: [png]
  }, 201);
  const b2 = await req(admin, '/admin/badges');
  assert.equal(b2.certifications, 0);
  assert.equal(b2.products, 1);
  assert.equal(b2.total, 2);
});
