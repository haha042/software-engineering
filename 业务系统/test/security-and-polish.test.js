import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';
import {openDatabase} from '../src/database.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

test('安全与打磨：防越权收藏/举报、失效脱敏、登录防枚举、降权清会话、交易中举报、轻量角标与一键已读', async t => {
  // 1. openDatabase 独立包含 admin_grants
  const rawDb = openDatabase(':memory:');
  assert.ok(rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='admin_grants'").get());
  rawDb.close();

  const now = Date.parse('2026-12-24T12:00:00+08:00');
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

  const admin = client(), seller = client(), buyer = client(), other = client();
  await req(admin, '/login', 'POST', {username: 'admin', password: 'AdminPassword123!'});
  const cat = await req(admin, '/admin/categories', 'POST', {name: '数码配件'}, 201);

  for (const [c, name, no] of [[seller, 'secseller', 'S901'], [buyer, 'secbuyer', 'S902'], [other, 'secother', 'S903']]) {
    await req(c, '/register', 'POST', {username: name, password: 'Password123'}, 201);
    await req(c, '/login', 'POST', {username: name, password: 'Password123'});
    const cert = await req(c, '/certifications', 'POST', {realName: '测试', studentNo: no}, 201);
    await req(admin, '/admin/certifications/' + cert.id, 'POST', {action: 'approve', offlineVerified: true});
  }
  const otherId = (await req(other, '/me')).user.id;

  // 2. 非公开商品（草稿/待审）不可越权收藏或举报
  const draft = await req(seller, '/products/draft', 'PUT', {title: '私密草稿', category: '数码配件', condition: '全新', description: '草稿详情', tradeType: 'sale', price: 100, deliveryLocation: '宿舍楼', images: [png]});
  const pending = await req(seller, '/products', 'POST', {title: '待审商品', categoryId: cat.id, condition: '九成新', description: '待审详情', tradeType: 'sale', price: 80, deliveryLocation: '北门', images: [png]}, 201);
  await req(buyer, '/products/' + draft.id + '/favorite', 'POST', {}, 404);
  await req(buyer, '/products/' + pending.id + '/favorite', 'POST', {}, 404);
  await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: draft.id, reasonType: '虚假信息', reason: '尝试举报草稿应被拒'}, 404);
  await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: pending.id, reasonType: '虚假信息', reason: '尝试举报待审应被拒'}, 404);

  // 3. 失效收藏不泄露 description / delivery_location / images
  await req(admin, '/admin/products/' + pending.id, 'POST', {action: 'approve'});
  await req(buyer, '/products/' + pending.id + '/favorite', 'POST', {}, 201);
  await req(seller, '/products/' + pending.id + '/status', 'POST', {action: 'off'});
  const favs = await req(buyer, '/favorites');
  assert.equal(favs.length, 1);
  assert.equal(favs[0].available, false);
  assert.deepEqual(favs[0].images, []);
  assert.equal(favs[0].description, undefined);
  assert.equal(favs[0].delivery_location, undefined);

  // 4. 交易前与交易过程中举报（完成后通过 orderId 拒绝）+ 协商取消红点 + 中文通知 + 一键已读
  const live = await req(seller, '/products', 'POST', {title: '耳机', categoryId: cat.id, condition: '九成新', description: '正常在售', tradeType: 'sale', price: 99, deliveryLocation: '图书馆', images: [png]}, 201);
  await req(admin, '/admin/products/' + live.id, 'POST', {action: 'approve'});
  // 交易前举报（在售商品）
  await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: live.id, reasonType: '虚假信息', reason: '交易前核查型号与图片不符'}, 201);
  // 下单后交易中举报（pending -> delivery）
  const order = await req(buyer, '/orders', 'POST', {productId: live.id, productVersion: 1, requestKey: 'sec-ord-001'}, 201);
  await req(other, '/reports', 'POST', {targetType: 'product', targetId: live.id, orderId: order.id, reasonType: '欺诈', reason: '路人越权举报订单'}, 403);
  const inTrade = await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: live.id, orderId: order.id, reasonType: '欺诈', reason: '卖家要求线下加价转账'}, 201);
  assert.equal(inTrade.status, 'pending');
  const adminReports = await req(admin, '/admin/reports?status=pending');
  assert.ok(adminReports.some(r => r.id === inTrade.id && r.reason.includes(`订单 #${order.id}`)));

  // 卖家接单 -> 买家发起协商取消 -> 卖家 /api/badges 订单红点应为 1，通知为中文
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'accept'});
  assert.equal((await req(seller, '/badges')).orders, 0);
  await req(buyer, '/orders/' + order.id + '/action', 'POST', {action: 'request_cancel', reason: '临时不需要了'});
  assert.equal((await req(seller, '/badges')).orders, 1);
  const sellerNotices = await req(seller, '/notifications');
  assert.ok(sellerNotices.some(n => n.message.includes('协商取消申请')));
  assert.ok(!sellerNotices.some(n => n.message.includes('request_cancel')));
  // 全部标为已读
  await req(seller, '/notifications/read-all', 'POST');
  assert.equal((await req(seller, '/badges')).notifications, 0);

  // 订单完成后不能再通过 orderId 发起交易中举报
  const cancelReqId = (await req(seller, '/orders'))[0].cancelRequests[0].id;
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'deny_cancel', cancelRequestId: cancelReqId});
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'deliver', location: '图书馆', note: '当面交付', occurredAt: now});
  await req(buyer, '/orders/' + order.id + '/action', 'POST', {action: 'confirm'});
  await req(seller, '/orders/' + order.id + '/action', 'POST', {action: 'confirm'});
  await req(buyer, '/reports', 'POST', {targetType: 'product', targetId: live.id, orderId: order.id, reasonType: '其他', reason: '交易完成后尝试走订单举报'}, 409);

  // 5. 登录防封禁枚举：错误密码返回 401，正确密码才返回 403
  await req(admin, '/admin/users/' + otherId + '/sanction', 'POST', {action: 'ban', reason: '测试防枚举封禁'});
  await req(client(), '/login', 'POST', {username: 'secother', password: 'WrongPassword1'}, 401);
  await req(client(), '/login', 'POST', {username: 'secother', password: 'Password123'}, 403);
  await req(admin, '/admin/users/' + otherId + '/sanction', 'POST', {action: 'lift', reason: '解除测试封禁'});

  // 6. 撤销管理员权限立即返回 403，且登录时自动清理过期会话
  app.db.prepare("INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES('expired-tok',?,'x',?)").run(otherId, now - 1000);
  await req(other, '/login', 'POST', {username: 'secother', password: 'Password123'});
  assert.equal(app.db.prepare("SELECT COUNT(*) n FROM sessions WHERE token_hash='expired-tok'").get().n, 0);
  await req(admin, '/admin/users/' + otherId + '/grant', 'POST', {action: 'grant', note: '临时授权'});
  await req(admin, '/admin/users/' + otherId + '/grant', 'POST', {action: 'revoke', note: '收回权限'});
  await req(other, '/admin/badges', 'GET', undefined, 403);

  // 7. 普通接口请求体大小限制（超过 256 KiB 返回 413）
  const huge = await fetch(base + '/api/login', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'a'.repeat(300 * 1024)})
  });
  assert.equal(huge.status, 413);
});
