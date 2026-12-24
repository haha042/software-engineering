import {summarize} from './statistics.js';

// 管理端角标数据源注册表：inTotal=true 计入左侧「管理工作台」红点总数；后续接入新页面只需改配置或追加来源。
const ADMIN_BADGE_SOURCES = Object.freeze([
  {key: 'certifications', inTotal: true, count: db => db.prepare("SELECT COUNT(*) n FROM certifications WHERE status='pending'").get().n},
  {key: 'products', inTotal: true, count: db => db.prepare("SELECT COUNT(*) n FROM products WHERE status='pending'").get().n},
  {key: 'reports', inTotal: true, count: db => db.prepare("SELECT COUNT(*) n FROM reports WHERE status='pending'").get().n},
  {key: 'banExpired', inTotal: true, count: (db, t) => db.prepare("SELECT COUNT(*) n FROM users WHERE status='banned' AND banned_until>0 AND banned_until<=?").get(t).n},
  {key: 'pausedOrders', inTotal: false, count: db => db.prepare("SELECT COUNT(*) n FROM orders WHERE paused=1 AND status IN ('pending','delivery','confirmation')").get().n},
]);

export function createAdminRoutes({db, now, auth, body, fail, text, tx, audit, notice, publicProduct}) {
  const computeAdminBadges = () => {
    const t = now();
    const result = {total: 0};
    for (const src of ADMIN_BADGE_SOURCES) {
      const n = Number(src.count(db, t) || 0);
      result[src.key] = n;
      if (src.inTotal) result.total += n;
    }
    return result;
  };
  return async function handleAdminRequest(req, url, send) {
    const path = url.pathname;
    const method = req.method;
    if(path==='/api/badges'&&method==='GET'){
      const u=auth(req);
      const notifications=db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND read_at IS NULL').get(u.id).n;
      const messages=db.prepare('SELECT COUNT(*) n FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE (c.buyer_id=? OR c.seller_id=?) AND m.sender_id<>? AND m.read_at IS NULL').get(u.id,u.id,u.id).n;
      const orders=u.role==='student'?db.prepare(`SELECT COUNT(*) n FROM orders WHERE paused=0 AND (
        (status='pending' AND seller_id=?)
        OR (status='delivery' AND cancel_status='pending' AND (buyer_id=? OR seller_id=?) AND cancel_by<>?)
        OR (status='confirmation' AND ((buyer_id=? AND buyer_confirmed=0) OR (seller_id=? AND seller_confirmed=0)))
      )`).get(u.id,u.id,u.id,u.id,u.id,u.id).n:0;
      return send(200,{notifications,messages,orders,admin:u.role==='admin'?computeAdminBadges():null});
    }
    if(path==='/api/admin/badges'&&method==='GET'){
      auth(req,'admin');
      return send(200,computeAdminBadges());
    }
    if(path==='/api/admin/statistics'&&method==='GET'){
      auth(req,'admin');
      const period=url.searchParams.get('period') ?? 'day';
      if(!['day','week'].includes(period))fail(400,'统计周期须为日或周');
      return send(200,summarize(db,now(),period));
    }
    if(path==='/api/admin/users'&&method==='GET'){
     const actor=auth(req,'admin');
     const users=db.prepare(`SELECT u.id,u.username,u.role,u.certified,u.nickname,u.bio,u.created_at,u.failed_attempts,u.locked_until,
      (SELECT status FROM certifications WHERE user_id=u.id ORDER BY id DESC LIMIT 1) certification_status,
      (SELECT COUNT(*) FROM products WHERE owner_id=u.id) product_count,
      (SELECT COUNT(*) FROM orders WHERE buyer_id=u.id OR seller_id=u.id) order_count
      FROM users u ORDER BY u.id DESC`).all();
     audit(actor.id,'read_accounts','users',`count=${users.length}`);
     return send(200,{users});
    }
    const accountMatch=path.match(/^\/api\/admin\/users\/(\d+)$/);
    if(accountMatch&&method==='GET'){
     const actor=auth(req,'admin');
     const account=db.prepare('SELECT id,username,role,certified,nickname,bio,avatar,created_at,failed_attempts,locked_until FROM users WHERE id=?').get(Number(accountMatch[1]));
     if(!account)fail(404,'账号不存在');
     const certifications=db.prepare('SELECT c.id,c.real_name,c.student_no,c.status,c.reason,c.created_at,c.reviewed_at,c.reviewed_by,u.username reviewer_name FROM certifications c LEFT JOIN users u ON u.id=c.reviewed_by WHERE c.user_id=? ORDER BY c.id DESC').all(account.id);
     const counts={products:db.prepare('SELECT COUNT(*) n FROM products WHERE owner_id=?').get(account.id).n,orders:db.prepare('SELECT COUNT(*) n FROM orders WHERE buyer_id=? OR seller_id=?').get(account.id,account.id).n};
     audit(actor.id,'read_account',account.id);
     return send(200,{account,certifications,counts,passwordSet:true});
    }
    if(path==='/api/admin/queue'&&method==='GET'){auth(req,'admin');return send(200,{certifications:db.prepare("SELECT c.*,u.username FROM certifications c JOIN users u ON u.id=c.user_id WHERE c.status='pending'").all(),products:db.prepare("SELECT * FROM products WHERE status='pending'").all().map(publicProduct)})}
    let match=path.match(/^\/api\/admin\/(certifications|products)\/(\d+)$/);if(match&&method==='POST'){const u=auth(req,'admin'),b=await body(req);if(!['approve','reject'].includes(b.action))fail(400,'审核动作错误');const id=+match[2],reason=b.action==='reject'?text(b.reason):'';tx(()=>{const review=audit(u.id,'review_'+match[1],id,b.action+' '+reason).lastInsertRowid;if(match[1]==='certifications'){const c=db.prepare('SELECT * FROM certifications WHERE id=?').get(id);if(!c||c.status!=='pending')fail(409,'申请已处理');if(b.action==='approve'&&b.offlineVerified!==true)fail(400,'请确认已线下核验');if(b.action==='approve'&&db.prepare("SELECT id FROM certifications WHERE student_no=? AND status='approved'").get(c.student_no))fail(409,'学号已绑定其他账号');db.prepare('UPDATE certifications SET status=?,reason=?,reviewed_by=?,reviewed_at=? WHERE id=?').run(b.action==='approve'?'approved':'rejected',reason,u.id,now(),id);if(b.action==='approve')db.prepare('UPDATE users SET certified=1 WHERE id=?').run(c.user_id);notice(c.user_id,'review:'+review,'认证审核：'+(b.action==='approve'?'通过':'驳回 '+reason))}else{const p=db.prepare('SELECT * FROM products WHERE id=?').get(id);if(!p||p.status!=='pending')fail(409,'商品已处理');db.prepare('UPDATE products SET status=?,review_reason=? WHERE id=?').run(b.action==='approve'?'live':'rejected',reason,id);notice(p.owner_id,'review:'+review,'商品审核：'+(b.action==='approve'?'通过':'驳回 '+reason))}});return send(200,{ok:true})}
  }
}
