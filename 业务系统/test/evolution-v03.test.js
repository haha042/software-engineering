import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';
import {openDatabase} from '../src/database.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

test('openDatabase 独立包含举报与异常订单处置表结构', () => {
  const db = openDatabase(':memory:');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('reports'));
  assert.ok(tables.includes('report_evidences'));
  const orderCols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  for (const col of ['paused_stage', 'paused_deadline', 'paused_at', 'pause_reason', 'close_reason']) {
    assert.ok(orderCols.includes(col), col);
  }
  db.close();
});

test('v0.3 演化：受控订单图取证、管理员通知、一键清理失效收藏、公开评价汇总与举报统计', async t => {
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

  const admin = client(), seller = client(), buyer = client(), stranger = client();
  await req(admin, '/login', 'POST', {username: 'admin', password: 'AdminPassword123!'});
  const cat = await req(admin, '/admin/categories', 'POST', {name: '书籍教材'}, 201);

  for (const [c, name, no] of [[seller, 'evseller', 'V001'], [buyer, 'evbuyer', 'V002'], [stranger, 'evother', 'V003']]) {
    await req(c, '/register', 'POST', {username: name, password: 'Password123'}, 201);
    await req(c, '/login', 'POST', {username: name, password: 'Password123'});
    const cert = await req(c, '/certifications', 'POST', {realName: '测试', studentNo: no}, 201);
    await req(admin, '/admin/certifications/' + cert.id, 'POST', {action: 'approve', offlineVerified: true});
  }
  const sellerId = (await req(seller, '/me')).user.id;

  // 发布 2 件商品
  const p1 = (await req(seller, '/products', 'POST', {title: '在售书', categoryId: cat.id, condition: '九成新', description: '好书', tradeType: 'sale', price: 20, deliveryLocation: '北门', images: [png]}, 201)).id;
  const p2 = (await req(seller, '/products', 'POST', {title: '待下架书', categoryId: cat.id, condition: '八成新', description: '旧书', tradeType: 'sale', price: 15, deliveryLocation: '北门', images: [png]}, 201)).id;
  await req(admin, '/admin/products/' + p1, 'POST', {action: 'approve'});
  await req(admin, '/admin/products/' + p2, 'POST', {action: 'approve'});

  // 一键清理失效收藏
  await req(buyer, '/products/' + p1 + '/favorite', 'POST', {}, 201);
  await req(buyer, '/products/' + p2 + '/favorite', 'POST', {}, 201);
  await req(seller, '/products/' + p2 + '/status', 'POST', {action: 'off'});
  const cleaned = await req(buyer, '/favorites/unavailable', 'DELETE');
  assert.equal(cleaned.removed, 1);
  const favs = await req(buyer, '/favorites');
  assert.deepEqual(favs.map(f => f.id), [p1]);

  // 举报 + 统计举报数 + 管理员红点总数
  await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: p1, reasonType: '虚假信息', reason: '验证统计与管理员通知与红点'}, 201);
  const stats = await req(admin, '/admin/statistics?period=day');
  assert.equal(stats.buckets.at(-1).reports, 1);
  assert.equal((await req(admin, '/admin/badges')).reports, 1);

  // 管理员站内通知已收到（认证 + 商品 + 举报）
  const adminNotices = await req(admin, '/notifications');
  assert.ok(adminNotices.some(n => n.message.includes('身份认证申请')));
  assert.ok(adminNotices.some(n => n.message.includes('待审核商品')));
  assert.ok(adminNotices.some(n => n.message.includes('新的举报')));

  // 下单 + 受控订单图取证（无理由 400、带理由 200 且写审计、路人 404）
  const order = await req(buyer, '/orders', 'POST', {productId: p1, productVersion: 1, requestKey: 'ev-ord-001'}, 201);
  const orders = await req(buyer, '/orders');
  const imgUrl = orders[0].snapshotImages[0];
  assert.ok(imgUrl.startsWith('/api/order-images/'));
  assert.equal((await fetch(base + imgUrl, {headers: {cookie: stranger.cookie}})).status, 404);
  assert.equal((await fetch(base + imgUrl, {headers: {cookie: admin.cookie}})).status, 400);
  const okImg = await fetch(base + imgUrl + '?reason=' + encodeURIComponent('处理纠纷核查订单原图'), {headers: {cookie: admin.cookie}});
  assert.equal(okImg.status, 200);
  assert.equal(okImg.headers.get('content-type'), 'image/png');
  const auditLogs = await req(admin, '/admin/audit?action=read_order_image');
  assert.ok(auditLogs.some(l => l.detail.includes('处理纠纷核查订单原图')));

  // 完成订单 + 评价 → 公开主页返回脱敏评价汇总
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'accept'});
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'deliver', location: '北门', note: '已交付', occurredAt: now});
  await req(buyer, '/orders/' + order.id + '/action', 'POST', {action: 'confirm'});
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'confirm'});
  await req(buyer, '/orders/' + order.id + '/reviews', 'POST', {rating: 5, content: '非常顺利，书很新！'}, 201);
  const pub = await req(stranger, '/users/' + sellerId);
  assert.equal(pub.reviews.count, 1);
  assert.equal(pub.reviews.average, 5);
  assert.equal(pub.reviews.items[0].content, '非常顺利，书很新！');
  assert.ok(pub.reviews.items[0].reviewer.includes('*'));

  // 发现闲置列表与商品详情返回卖家信息及历史评价（不泄露学号/真实姓名）
  const p3 = (await req(seller, '/products', 'POST', {title: '新上架教材', categoryId: cat.id, condition: '九成新', description: '附笔记', tradeType: 'sale', price: 30, deliveryLocation: '北门', images: [png]}, 201)).id;
  await req(admin, '/admin/products/' + p3, 'POST', {action: 'approve'});
  const market = await req(client(), '/products');
  const cardItem = market.find(item => item.id === p3);
  assert.equal(cardItem.seller_review_count, 1);
  assert.equal(cardItem.seller_rating_avg, 5);
  const detail = await req(client(), '/products/' + p3);
  assert.equal(detail.seller.username, 'evseller');
  assert.equal(detail.seller.completedCount, 1);
  assert.equal(detail.seller.reviews.count, 1);
  assert.equal(detail.seller.reviews.average, 5);
  assert.equal(detail.seller.reviews.items[0].product_title, '在售书');
  assert.equal(detail.seller.student_no, undefined);
  assert.equal(detail.seller.real_name, undefined);
});
