// 生成一组纯虚构的演示与验收测试数据（不含任何真实身份资料）。
// 用法：在 业务系统/ 目录执行 `npm run seed`（追加 `--reset` 可先清空旧数据重建）。
import {existsSync} from 'node:fs';
import {randomBytes, scryptSync} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {openDatabase} from '../src/database.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const dbPath = process.env.DATABASE_PATH || 'data/campus.sqlite';
const reset = process.argv.includes('--reset');

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makePng(topRgb, botRgb, accentRgb, w = 320, h = 240) {
  const raw = Buffer.alloc(h * (1 + w * 3));
  const cx = w / 2, cy = h / 2, r = 44;
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    const t = y / (h - 1);
    const br = Math.round(topRgb[0] + (botRgb[0] - topRgb[0]) * t);
    const bg = Math.round(topRgb[1] + (botRgb[1] - topRgb[1]) * t);
    const bb = Math.round(topRgb[2] + (botRgb[2] - topRgb[2]) * t);
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 3;
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r * r) {
        raw[p] = accentRgb[0]; raw[p + 1] = accentRgb[1]; raw[p + 2] = accentRgb[2];
      } else if (Math.abs(Math.sqrt(d2) - (r + 14)) <= 2.2) {
        raw[p] = 255; raw[p + 1] = 255; raw[p + 2] = 255;
      } else {
        raw[p] = br; raw[p + 1] = bg; raw[p + 2] = bb;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return 'data:image/png;base64,' + Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const imgs = [
  [[219, 234, 254], [147, 197, 253], [37, 99, 235]],
  [[209, 250, 229], [110, 231, 183], [5, 150, 105]],
  [[254, 243, 199], [252, 211, 77], [217, 119, 6]],
  [[243, 232, 255], [216, 180, 254], [124, 58, 237]],
  [[255, 228, 230], [253, 164, 175], [225, 29, 72]],
  [[207, 250, 254], [103, 232, 249], [8, 145, 178]],
  [[255, 237, 213], [253, 186, 116], [234, 88, 12]],
  [[226, 232, 240], [148, 163, 184], [51, 65, 85]],
].map(p => makePng(p[0], p[1], p[2]));

function hashPwd(p) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(p, salt, 64).toString('hex')}`;
}

const db = openDatabase(dbPath);
const now = Date.now();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

db.exec('BEGIN IMMEDIATE');
try {
  // 确保管理员账号存在（若首次运行尚未建库，使用 .env 中的 ADMIN_PASSWORD 初始化）
  let admin = db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
  if (!admin) {
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword || adminPassword.length < 12) {
      throw new Error('请先执行 npm run setup 生成 .env（或设置至少 12 位 ADMIN_PASSWORD）');
    }
    const id = Number(db.prepare("INSERT INTO users(username,password_hash,role,created_at) VALUES('admin',?,'admin',?)").run(hashPwd(adminPassword), now).lastInsertRowid);
    admin = {id};
  }

  if (reset) {
    for (const table of [
      'report_evidences', 'reports', 'messages', 'conversations', 'reviews',
      'cancel_requests', 'order_images', 'events', 'orders', 'favorites',
      'product_images', 'products', 'certifications', 'categories',
      'notifications', 'notification_outbox', 'audit', 'admin_grants', 'sessions'
    ]) {
      db.exec(`DELETE FROM ${table}`);
    }
    db.prepare("DELETE FROM users WHERE id<>?").run(admin.id);
  } else if (db.prepare("SELECT COUNT(*) n FROM users WHERE username='demo_lin'").get().n > 0) {
    db.exec('ROLLBACK');
    console.log('检测到演示数据已存在（demo_lin）。如需重建，请执行：node scripts/seed-demo.js --reset');
    process.exit(0);
  }

  const pwdHash = hashPwd('Campus2026!');

  // 1. 分类（5 启用 + 1 停用）
  const insCat = db.prepare('INSERT INTO categories(name,status,sort,created_at,disabled_at) VALUES(?,?,?,?,?)');
  const cats = {};
  for (const [name, status, sort, disabledAt] of [
    ['教材教辅', 'active', 10, null],
    ['数码外设', 'active', 20, null],
    ['宿舍生活', 'active', 30, null],
    ['运动户外', 'active', 40, null],
    ['文具办公', 'active', 50, null],
    ['乐器影音', 'disabled', 90, now - 3 * DAY],
  ]) {
    cats[name] = {id: Number(insCat.run(name, status, sort, now - 14 * DAY, disabledAt).lastInsertRowid), name};
  }

  // 2. 7 个纯虚构学生账号（密码统一 Campus2026!）
  const insUser = db.prepare(`INSERT INTO users(username,password_hash,role,certified,failed_attempts,locked_until,created_at,nickname,bio,avatar,status,limited_until,banned_until,status_reason) VALUES(?,?,'student',?,0,0,?,?,?,?,?,?,?,?)`);
  const users = {};
  for (const u of [
    ['demo_lin', 1, now - 16 * DAY, '林知夏', '软件学院大三，出专业课教材和宿舍小电器，北门图书馆自提方便。', '', 'normal', 0, 0, ''],
    ['demo_chen', 1, now - 12 * DAY, '陈星河', '爱淘二手数码和运动用品，回复快，支持当面验货。', '', 'normal', 0, 0, ''],
    ['demo_zhou', 1, now - 10 * DAY, '周明月', '数码发烧友，物品均有原盒，支持以物易物。', '', 'normal', 0, 0, ''],
    ['demo_wu', 0, now - 1 * DAY, '吴新宇', '刚入学的新生，身份认证待审核中（可先体验未认证收藏与交易前举报）。', '', 'normal', 0, 0, ''],
    ['demo_limit', 1, now - 15 * DAY, '郑受限', '演示账号：处于 7 天交易限制期。', '', 'limited', now + 5 * DAY, 0, '重复发布失实价格信息（演示数据）'],
    ['demo_ban', 1, now - 20 * DAY, '孙封禁', '演示账号：处于 30 天封禁期。', '', 'banned', 0, now + 28 * DAY, '发布违规引流内容（演示数据）'],
    ['demo_review', 1, now - 42 * DAY, '钱待复核', '演示账号：30 天封禁已满期，待管理员人工复核。', '', 'banned', 0, now - 1 * DAY, '历史违规封禁满期待复核（演示数据）'],
  ]) {
    users[u[0]] = Number(insUser.run(u[0], pwdHash, u[1], u[2], u[3], u[4], u[5], u[6], u[7], u[8], u[9]).lastInsertRowid);
  }

  // 3. 认证记录（6 通过 + 1 待审）
  const insCert = db.prepare('INSERT INTO certifications(user_id,real_name,student_no,status,reason,reviewed_by,created_at,reviewed_at) VALUES(?,?,?,?,?,?,?,?)');
  for (const [uname, real, no, status, daysAgo] of [
    ['demo_lin', '林知夏', '2024010001', 'approved', 16],
    ['demo_chen', '陈星河', '2024010002', 'approved', 12],
    ['demo_zhou', '周明月', '2024010003', 'approved', 10],
    ['demo_limit', '郑受限', '2024010004', 'approved', 15],
    ['demo_ban', '孙封禁', '2024010005', 'approved', 20],
    ['demo_review', '钱待复核', '2024010006', 'approved', 42],
    ['demo_wu', '吴新宇', '2026010099', 'pending', 1],
  ]) {
    insCert.run(users[uname], real, no, status, null, status === 'approved' ? admin.id : null, now - daysAgo * DAY, status === 'approved' ? now - daysAgo * DAY + HOUR : null);
  }

  // 4. 商品（17 件，覆盖全状态与三种交易方式）
  const insProd = db.prepare(`INSERT INTO products(owner_id,title,category,condition_text,description,trade_type,price,expectation,status,review_reason,created_at,delivery_location,category_id,version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)`);
  const insImg = db.prepare('INSERT INTO product_images(product_id,data_url) VALUES(?,?)');
  const prods = {};
  const addProd = (key, owner, title, catName, cond, desc, type, price, exp, status, reason, daysAgo, loc, imgIdx) => {
    const c = cats[catName];
    const id = Number(insProd.run(users[owner], title, c.name, cond, desc, type, price, exp, status, reason, now - daysAgo * DAY, loc, c.id).lastInsertRowid);
    if (imgIdx !== null) insImg.run(id, imgs[imgIdx % imgs.length]);
    prods[key] = id;
    return id;
  };

  // 在售 (9)
  addProd('os_book', 'demo_lin', '操作系统概念（第9版影印版）', '教材教辅', '九成新', '书页平整无缺页，附送实验指导笔记，期末复习够用。', 'sale', 3200, '', 'live', null, 5, '北校区图书馆正门', 0);
  addProd('se_book', 'demo_lin', '软件工程：实践者的研究方法', '教材教辅', '九五新', '几乎全新，无折角涂写，适合软件工程课程参考。', 'sale', 4500, '', 'live', null, 4, '教学楼A座大厅', 5);
  addProd('fan', 'demo_lin', '静音桌面循环小风扇（USB充电）', '宿舍生活', '九成新', '四档风速超静音，适合图书馆与宿舍书桌使用，续航约8小时。', 'sale', 2900, '', 'live', null, 4, '梅园三舍楼下', 2);
  addProd('mouse', 'demo_zhou', '罗技无线静音蓝牙鼠标', '数码外设', '九五新', '双模连接可切三台设备，按键静音，带原装接收器与电池。', 'sale', 11800, '', 'live', null, 3, '南校区信息楼一楼', 7);
  addProd('cable', 'demo_zhou', '百瓦氮化镓快充线（C-to-C 2米）', '数码外设', '全新', '凑单多买了一条未拆封，免费送给有需要的同学。', 'gift', 0, '', 'live', null, 3, '南校区食堂门口', 1);
  addProd('yoga', 'demo_chen', '加厚防滑瑜伽垫（10mm含绑带）', '运动户外', '八五新', 'TPE环保材质无异味，用过五六次已彻底擦洗消毒。', 'sale', 3800, '', 'live', null, 2, '西区体育馆门口', 6);
  addProd('kindle', 'demo_zhou', 'Kindle Paperwhite 电子书阅读器', '数码外设', '八五新', '带背光和原装休眠保护套，屏幕无划痕，想以物易物换外设。', 'exchange', null, '希望换一台机械键盘或便携显示器，成色好可补差价', 'live', null, 2, '南校区图书馆正门', 3);
  addProd('cet_book', 'demo_chen', '大学英语六级真题套卷+词汇手册', '教材教辅', '八成新', '最新12套真题干净未写，免费转让给备考同学。', 'gift', 0, '', 'live', null, 1, '北校区二食堂门口', 1);
  addProd('guitar', 'demo_zhou', '38寸民谣入门木吉他（含琴包）', '乐器影音', '九成新', '弦距已调低好按不打品，附变调夹和拨片（停用分类历史商品演示）。', 'sale', 19900, '', 'live', null, 7, '学生活动中心大厅', 4);

  // 待审核 (2)
  addProd('hub_pending', 'demo_chen', '七合一 Type-C 铝合金扩展坞', '数码外设', '九成新', '支持4K HDMI与PD100W快充，功能完好。', 'sale', 5900, '', 'pending', null, 0.4, '教学楼B座大厅', 7);
  addProd('kettle_pending', 'demo_lin', '宿舍折叠硅胶电热水壶', '宿舍生活', '全新', '低功率宿舍适用，全新未拆盒。', 'sale', 4800, '', 'pending', null, 0.2, '梅园三舍楼下', 0);

  // 已驳回 (1)
  addProd('battery_rej', 'demo_lin', '20000mAh 移动电源（数显款）', '数码外设', '八成新', '双向快充支持笔记本应急供电。', 'sale', 6500, '', 'rejected', '请补充正面3C安全认证清晰照片后重新提交', 2, '梅园三舍楼下', 6);

  // 已下架 (1)
  addProd('racket_off', 'demo_lin', '双人羽毛球拍套装（含一桶球）', '运动户外', '八成新', '碳素入门拍，已更换新吸汗手胶。', 'sale', 7500, '', 'off', null, 6, '体育馆东门', 4);

  // 草稿 (1)
  addProd('draft_lamp', 'demo_lin', '夹式护眼阅读小台灯（草稿）', '宿舍生活', '九成新', '晚点回宿舍补拍开灯效果图。', 'sale', 2200, '', 'draft', null, 0.1, '梅园三舍楼下', 2);

  // 已预订 (2)：1 笔 pending（测交易中举报），1 笔 delivery + 待回应协商取消（测协商取消红点）
  addProd('monitor_res', 'demo_lin', '24寸 IPS 护眼显示器（1080P 75Hz）', '数码外设', '九成新', '无坏点暗斑，配原装电源和HDMI线，当面通电验机。', 'sale', 36000, '', 'reserved', null, 3, '北校区计算机楼一楼', 5);
  addProd('pad_res', 'demo_zhou', '手写数位板（含压感笔与备用笔芯）', '数码外设', '九成新', '做笔记和画图很顺手，支持Windows与macOS。', 'sale', 14000, '', 'reserved', null, 2.5, '南校区信息楼大厅', 3);

  // 已成交 (2)：1 笔已有双方评价与回复，1 笔待评价（直接演示 5 颗星星点击评分！）
  addProd('alg_sold', 'demo_zhou', '算法导论（第3版中文精装）', '教材教辅', '九成新', '经典黑书，品相极好无笔记。', 'sale', 6800, '', 'sold', null, 8, '南校区图书馆正门', 0);
  addProd('db_sold', 'demo_lin', '数据库系统概论（第6版）', '教材教辅', '九成新', '带课后习题精解，干净整洁。', 'sale', 2600, '', 'sold', null, 5, '北校区图书馆正门', 5);

  // 5. 收藏（含未认证收藏 + 1 件已下架失效收藏）
  const insFav = db.prepare('INSERT INTO favorites(user_id,product_id,created_at) VALUES(?,?,?)');
  insFav.run(users.demo_chen, prods.racket_off, now - 4 * DAY); // 已失效
  insFav.run(users.demo_chen, prods.fan, now - 2 * DAY);
  insFav.run(users.demo_chen, prods.mouse, now - 1 * DAY);
  insFav.run(users.demo_wu, prods.os_book, now - 5 * HOUR);     // 未认证学生收藏

  // 6. 订单（4 笔：pending / delivery+协商取消 / completed+已评 / completed+待5星评价）
  const insOrder = db.prepare(`INSERT INTO orders(product_id,buyer_id,seller_id,status,paused,snapshot,offer,topup,payer,request_key,deadline,created_at,delivery,buyer_confirmed,seller_confirmed,cancel_by,cancel_status,cancel_reason,completed_at) VALUES(?,?,?,?,0,?,NULL,0,NULL,?,?,?,?,?,?,?,?,?,?)`);
  const insOImg = db.prepare("INSERT INTO order_images(order_id,kind,source_image_id,data_url) VALUES(?,'target',?,?)");
  const insEvt = db.prepare('INSERT INTO events(order_id,actor_id,action,detail,created_at) VALUES(?,?,?,?,?)');
  const copyImgs = (oid, pid) => {
    for (const r of db.prepare('SELECT id,data_url FROM product_images WHERE product_id=?').all(pid)) insOImg.run(oid, r.id, r.data_url);
  };

  // 订单 #1：pending（待卖家 demo_lin 接单；买家 demo_chen 可直接体验「交易中举报」）
  const mRow = db.prepare('SELECT * FROM products WHERE id=?').get(prods.monitor_res);
  const o1 = Number(insOrder.run(prods.monitor_res, users.demo_chen, users.demo_lin, 'pending', JSON.stringify(mRow), 'seed-ord-001', now + 40 * HOUR, now - 8 * HOUR, null, 0, 0, null, null, null, null).lastInsertRowid);
  copyImgs(o1, prods.monitor_res);
  insEvt.run(o1, users.demo_chen, 'create', '买家发起下单，等待卖家接单', now - 8 * HOUR);

  // 订单 #2：delivery + 协商取消待回应（买家 demo_chen 发起，卖家 demo_zhou 左侧订单红点 +1）
  const pRow = db.prepare('SELECT * FROM products WHERE id=?').get(prods.pad_res);
  const o2 = Number(insOrder.run(prods.pad_res, users.demo_chen, users.demo_zhou, 'delivery', JSON.stringify(pRow), 'seed-ord-002', now + 24 * HOUR, now - 2 * DAY, null, 0, 0, users.demo_chen, 'pending', '最近课程变动暂不需要数位板了，不好意思', null).lastInsertRowid);
  copyImgs(o2, prods.pad_res);
  insEvt.run(o2, users.demo_chen, 'create', '买家发起下单', now - 2 * DAY);
  insEvt.run(o2, users.demo_zhou, 'accept', '卖家已接单', now - 2 * DAY + 2 * HOUR);
  insEvt.run(o2, users.demo_chen, 'request_cancel', '最近课程变动暂不需要数位板了，不好意思', now - 6 * HOUR);
  db.prepare("INSERT INTO cancel_requests(order_id,requested_by,requested_at,reason,status) VALUES(?,?,?,?,'pending')")
    .run(o2, users.demo_chen, now - 6 * HOUR, '最近课程变动暂不需要数位板了，不好意思');

  // 订单 #3：已完成 + 买家已评 5 星 + 卖家已回复（demo_zhou 卡片和商品详情立即展示 5 星评价！）
  const aRow = db.prepare('SELECT * FROM products WHERE id=?').get(prods.alg_sold);
  const o3 = Number(insOrder.run(prods.alg_sold, users.demo_chen, users.demo_zhou, 'completed', JSON.stringify(aRow), 'seed-ord-003', now - 6 * DAY, now - 7 * DAY, JSON.stringify({location: '南校区图书馆正门', note: '当面验书交付', recordedAt: now - 6 * DAY, items: null}), 1, 1, null, null, null, now - 6 * DAY + 2 * HOUR).lastInsertRowid);
  copyImgs(o3, prods.alg_sold);
  insEvt.run(o3, users.demo_chen, 'create', '', now - 7 * DAY);
  insEvt.run(o3, users.demo_zhou, 'accept', '', now - 7 * DAY + HOUR);
  insEvt.run(o3, users.demo_zhou, 'deliver', '南校区图书馆正门', now - 6 * DAY);
  insEvt.run(o3, users.demo_chen, 'confirm', '', now - 6 * DAY + HOUR);
  insEvt.run(o3, users.demo_zhou, 'confirm', '', now - 6 * DAY + 2 * HOUR);
  db.prepare('INSERT INTO reviews(order_id,reviewer_id,reviewee_id,rating,content,created_at,reply,reply_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(o3, users.demo_chen, users.demo_zhou, 5, '书几乎跟新的一样，学长非常守时，交流很愉快！', now - 5 * DAY, '谢谢好评，祝算法课顺利拿高分！', now - 5 * DAY + 3 * HOUR);

  // 订单 #4：已完成 + 仅卖家已评（买家 demo_chen 尚未评价 → 点进订单 #4 可直接体验 5 颗星星点击评价！同时林知夏已有 1 条历史评价）
  const dRow = db.prepare('SELECT * FROM products WHERE id=?').get(prods.db_sold);
  const o4 = Number(insOrder.run(prods.db_sold, users.demo_chen, users.demo_lin, 'completed', JSON.stringify(dRow), 'seed-ord-004', now - 3 * DAY, now - 4 * DAY, JSON.stringify({location: '北校区图书馆正门', note: '当面交付教材与习题册', recordedAt: now - 3 * DAY, items: null}), 1, 1, null, null, null, now - 3 * DAY + 2 * HOUR).lastInsertRowid);
  copyImgs(o4, prods.db_sold);
  insEvt.run(o4, users.demo_chen, 'create', '', now - 4 * DAY);
  insEvt.run(o4, users.demo_lin, 'accept', '', now - 4 * DAY + HOUR);
  insEvt.run(o4, users.demo_lin, 'deliver', '北校区图书馆正门', now - 3 * DAY);
  insEvt.run(o4, users.demo_chen, 'confirm', '', now - 3 * DAY + HOUR);
  insEvt.run(o4, users.demo_lin, 'confirm', '', now - 3 * DAY + 2 * HOUR);
  db.prepare('INSERT INTO reviews(order_id,reviewer_id,reviewee_id,rating,content,created_at,reply,reply_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(o4, users.demo_lin, users.demo_chen, 5, '买家很爽快，准时在图书馆门口完成交接！', now - 2 * DAY, null, null);

  // 7. 私信会话（含未读消息）
  const convId = Number(db.prepare('INSERT INTO conversations(product_id,buyer_id,seller_id,created_at) VALUES(?,?,?,?)').run(prods.os_book, users.demo_chen, users.demo_lin, now - 2 * DAY).lastInsertRowid);
  const insMsg = db.prepare('INSERT INTO messages(conversation_id,sender_id,content,request_key,created_at,read_at) VALUES(?,?,?,?,?,?)');
  insMsg.run(convId, users.demo_chen, '你好，这本操作系统教材今天下午能在北图门口看看书吗？', 'seed-msg-1', now - 2 * DAY, now - 2 * DAY + HOUR);
  insMsg.run(convId, users.demo_lin, '可以的，我五点下课直接带过去。', 'seed-msg-2', now - 2 * DAY + HOUR, now - 2 * DAY + 2 * HOUR);
  insMsg.run(convId, users.demo_chen, '好的，那我到时候提前给你发消息，附带的笔记也麻烦带上～', 'seed-msg-3', now - 3 * HOUR, null);

  // 8. 举报（1 条在售商品交易前待处理举报，附 2 条文本证据）
  const repId = Number(db.prepare('INSERT INTO reports(reporter_id,target_type,target_id,reason_type,reason,status,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(users.demo_wu, 'product', prods.fan, '虚假信息', '商品标注九成新但未说明续航是否衰减，建议核查（演示数据）', 'pending', now - 10 * HOUR).lastInsertRowid);
  db.prepare('INSERT INTO report_evidences(report_id,uploader_id,kind,content,created_at) VALUES(?,?,?,?,?)').run(repId, users.demo_wu, 'text', '描述未写购买年份', now - 10 * HOUR);
  db.prepare('INSERT INTO report_evidences(report_id,uploader_id,kind,content,created_at) VALUES(?,?,?,?,?)').run(repId, users.demo_wu, 'text', '建议补充实物铭牌图', now - 10 * HOUR);

  // 9. 审计日志（含 2 条封禁记录，供运营统计展示封禁计数）
  const insAudit = db.prepare('INSERT INTO audit(actor_id,action,target,detail,created_at) VALUES(?,?,?,?,?)');
  insAudit.run(admin.id, 'limit_account', String(users.demo_limit), '重复发布失实价格信息（演示数据）', now - 2 * DAY);
  insAudit.run(admin.id, 'ban_account', String(users.demo_ban), '发布违规引流内容（演示数据）', now - 5 * HOUR);
  insAudit.run(admin.id, 'ban_account', String(users.demo_review), '历史违规封禁满期待复核（演示数据）', now - 31 * DAY);

  // 10. 站内通知（学生 + 管理员均有未读，展示未读高亮与全部已读）
  const insNotice = db.prepare('INSERT INTO notifications(user_id,message,read_at,created_at) VALUES(?,?,?,?)');
  insNotice.run(users.demo_lin, `订单 #${o1}：买家 陈星河 已下单《24寸 IPS 护眼显示器》，请在48小时内确认接单。`, null, now - 8 * HOUR);
  insNotice.run(users.demo_lin, '商品审核驳回：《20000mAh 移动电源》请补充正面3C安全认证清晰照片后重新提交。', null, now - 2 * DAY);
  insNotice.run(users.demo_zhou, `订单 #${o2}：对方发起了协商取消申请，请及时回应。`, null, now - 6 * HOUR);
  insNotice.run(users.demo_chen, `订单 #${o3}：卖家已回复你的 5 星评价。`, now - 4 * DAY, now - 5 * DAY + 3 * HOUR);
  insNotice.run(users.demo_chen, `订单 #${o4} 已完成，欢迎前往订单详情点击星星为卖家评分。`, null, now - 2 * DAY);
  insNotice.run(admin.id, '收到新的学生身份认证申请（demo_wu），请前往工作台核验。', null, now - 1 * DAY);
  insNotice.run(admin.id, `收到新的待审核商品：《宿舍折叠硅胶电热水壶》。`, null, now - 5 * HOUR);
  insNotice.run(admin.id, `收到新的举报 #${repId}（虚假信息），请前往举报处理查看。`, null, now - 10 * HOUR);

  db.exec('COMMIT');
  console.log('全新演示数据生成成功：6 分类、7 学生账号（密码统一 Campus2026!）、18 件商品、4 收藏、4 订单、2 评价、3 私信、1 举报、3 处置审计、8 通知。');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
} finally {
  db.close();
}
