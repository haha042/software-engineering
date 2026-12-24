import {createServer} from 'node:http';
import {randomBytes,createHash,scryptSync,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createAccountRoutes} from './accounts.js';
import {createProductRoutes} from './products.js';
import {createAdminRoutes} from './admin.js';
import {createCategoryRoutes} from './categories.js';
import {createOrderRoutes} from './orders.js';
import {createConversationRoutes} from './conversations.js';
import {createGrantRoutes} from './grants.js';
import {createSanctionRoutes, SANCTION_POLICIES} from './sanctions.js';
import {createReportRoutes} from './reports.js';
import {createModerationRoutes} from './moderation.js';
import {createAdminConversationRoutes} from './admin-conversations.js';
import {openDatabase} from './database.js';
const hash=x=>createHash('sha256').update(x).digest('hex');
function passwordHash(p){const salt=randomBytes(16).toString('hex');return `${salt}:${scryptSync(p,salt,64).toString('hex')}`;}
function verify(p,stored){const [salt,h]=stored.split(':');return timingSafeEqual(scryptSync(p,salt,64),Buffer.from(h,'hex'));}
// 可选 code：稳定的业务错误码，供前端区分「版本过期需刷新」等场景；旧调用不传时行为不变。
class Failure extends Error{constructor(status,message,code){super(message);this.status=status;this.code=code;}}
const fail=(s,m,code)=>{throw new Failure(s,m,code)};
const text=(x,min=1,max=2000)=>{if(typeof x!=='string'||x.trim().length<min||x.trim().length>max)fail(400,`文字须为${min}～${max}字符`);return x.trim()};
function amount(v){if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>99999.99||Math.abs(v*100-Math.round(v*100))>1e-6)fail(400,'金额范围0～99999.99，最多两位小数');return Math.round(v*100)}
function images(value){if(!Array.isArray(value)||value.length<1||value.length>6)fail(400,'须提供1～6张图片');return value.map(v=>{if(typeof v!=='string')fail(400,'图片格式错误');const match=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);if(!match)fail(400,'仅允许PNG/JPEG图片');const b=Buffer.from(match[2],'base64');const png=b.length>=24&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.subarray(12,16).toString()==='IHDR'&&b.readUInt32BE(16)>0&&b.readUInt32BE(20)>0;const jpeg=b.length>=4&&b[0]===255&&b[1]===216&&b.at(-2)===255&&b.at(-1)===217;if(b.length>5242880||!(match[1]==='png'?png:jpeg))fail(400,'图片内容或大小不合要求');return v})}
export function createApp({database='data/campus.sqlite',adminPassword,clock=Date.now}={}){
 const db=openDatabase(database);const now=()=>clock();
 if(!db.prepare("SELECT id FROM users WHERE role='admin'").get()){if(!adminPassword||adminPassword.length<12)throw new Error('首次启动须设置至少12字符ADMIN_PASSWORD');db.prepare("INSERT INTO users(username,password_hash,role,created_at) VALUES(?,?,'admin',?)").run('admin',passwordHash(adminPassword),now());}
 const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}};
 const audit=(u,action,target,detail='')=>db.prepare('INSERT INTO audit(actor_id,action,target,detail,created_at) VALUES(?,?,?,?,?)').run(u,action,String(target),detail,now());
 const notice=(userId,eventKey,message)=>db.prepare(`
  INSERT INTO notification_outbox(user_id,event_key,message,created_at) VALUES(?,?,?,?)
  ON CONFLICT(user_id,event_key) DO NOTHING
 `).run(userId,eventKey,message,now());
 function flushNotifications(){
  try{
   transaction(()=>{
    const pending=db.prepare('SELECT * FROM notification_outbox WHERE delivered_at IS NULL ORDER BY created_at,event_key,user_id').all();
    const deliver=db.prepare('INSERT INTO notifications(user_id,message,created_at) VALUES(?,?,?)');
    const mark=db.prepare('UPDATE notification_outbox SET delivered_at=? WHERE user_id=? AND event_key=?');
    for(const item of pending){
     deliver.run(item.user_id,item.message,item.created_at);
     mark.run(now(),item.user_id,item.event_key);
    }
   });
  }catch(error){
   console.error('notification delivery failed; will retry',error.message);
  }
 }
 const tx=fn=>{
  const result=transaction(fn);
  server.requestTimeout=30_000;server.headersTimeout=10_000;
 flushNotifications();
  return result;
 };
 const quota=u=>db.prepare("SELECT COUNT(*) n FROM products WHERE owner_id=? AND status IN ('pending','live')").get(u).n;
 async function body(req, maxBytes = 256 * 1024){
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>maxBytes)fail(413,'请求内容过大');chunks.push(chunk);}
  let data;
  try{data=JSON.parse(Buffer.concat(chunks).toString()||'{}');}catch{fail(400,'JSON格式错误');}
  if(data===null||typeof data!=='object'||Array.isArray(data))fail(400,'请求内容必须为JSON对象');
  return data;
 }
 const session=req=>{const cookie=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('campus_session='));if(!cookie)return null;return db.prepare('SELECT s.csrf,s.token_hash,u.id,u.username,u.role,u.certified,u.avatar,u.status,u.limited_until,u.banned_until,u.status_reason FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(hash(cookie.slice(15)),now())};
 // 处置状态按 SANCTION_POLICIES 统一判定：autoLift 为 true 时到期自动恢复，否则保持拦截待复核。
 function accountState(u){
  const policy=SANCTION_POLICIES[u.status];
  if(!policy)return 'normal';
  if(Number(u[policy.untilColumn]||0)>now())return u.status;
  if(policy.autoLift){
   db.prepare("UPDATE users SET status='normal',limited_until=0,banned_until=0,status_reason='' WHERE id=?").run(u.id);
   u.status='normal';u.limited_until=0;u.banned_until=0;
   return 'normal';
  }
  return policy.expiredState;
 }
 // 集中式权限策略表：后续新增接口直接复用策略键，避免在路由里散写角色判断。
 const AUTH_POLICIES={
  any:()=>{},
  admin:u=>{if(u.role!=='admin')fail(403,'需要管理员权限');},
  member:u=>{if(!u.certified)fail(403,'需要已认证学生身份');},
  student_account:u=>{if(u.role!=='student')fail(403,'仅限学生账号操作');},
  student:(u,state)=>{if(u.role!=='student'||!u.certified)fail(403,'需要已认证学生身份');if(state==='limited')fail(403,'账号处于限制期，暂停新增交易');},
 };
 function auth(req,role='any'){
  const u=session(req);if(!u)fail(401,'请先登录');
  const state=accountState(u);
  if(state==='banned'||state==='ban_expired'){db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);fail(403,state==='ban_expired'?'账号封禁已满期，待管理员复核后方可登录':'账号已被封禁，无法登录使用');}
  const check=AUTH_POLICIES[role];if(!check)fail(500,'未知权限策略');
  check(u,state);
  if(!['GET','HEAD'].includes(req.method)&&req.headers['x-csrf-token']!==u.csrf)fail(403,'请求校验失败，请刷新登录');
  return u;
 }
 const notifyAdmins=(eventKey,message)=>{
  for(const a of db.prepare("SELECT id FROM users WHERE role='admin'").all())notice(a.id,eventKey,message);
 };
 const requireAuditReason=url=>{
  const reason=(url.searchParams.get('reason')||'').trim();
  if(reason.length<4||reason.length>200)fail(400,'查阅理由须为4～200字符');
  return reason;
 };
 const maskName=s=>!s?'匿名':s.length<=2?s[0]+'*':s.slice(0,2)+'***'+s.slice(-1);
 const sellerInfo=ownerId=>{
  const p=db.prepare('SELECT id,username,nickname,bio,certified,avatar,role FROM users WHERE id=?').get(ownerId);
  if(!p)return null;
  const completedCount=db.prepare("SELECT COUNT(*) n FROM orders WHERE seller_id=? AND status='completed'").get(p.id).n;
  const revRows=db.prepare(`SELECT r.rating,r.content,r.reply,r.created_at,u.username,u.nickname,pr.title product_title
   FROM reviews r JOIN users u ON u.id=r.reviewer_id JOIN orders o ON o.id=r.order_id LEFT JOIN products pr ON pr.id=o.product_id
   WHERE r.reviewee_id=? ORDER BY r.id DESC`).all(p.id);
  const reviews={
   count:revRows.length,
   average:revRows.length?Math.round(revRows.reduce((s,r)=>s+r.rating,0)/revRows.length*10)/10:null,
   items:revRows.map(r=>({rating:r.rating,content:r.content,reply:r.reply,created_at:r.created_at,product_title:r.product_title||'',reviewer:maskName(r.nickname||r.username)}))
  };
  return {
   profile:{id:p.id,username:p.username,nickname:p.nickname||'',bio:p.bio||'',certified:!!p.certified,avatarVersion:p.avatar?hash(p.avatar).slice(0,16):null},
   completedCount,
   reviews
  };
 };
 const publicProduct=p=>({...p,images:db.prepare('SELECT id FROM product_images WHERE product_id=?').all(p.id).map(x=>`/api/images/${x.id}`)});
 const shared = {db, now, auth, body, fail, text};
 const {handleOrderRequest, expire} = createOrderRoutes({...shared, session, images, amount, tx, quota, notice, audit, accountState, requireAuditReason});
 const routes = [
  createAccountRoutes({...shared, session, images, hash, passwordHash, verify, randomBytes, publicProduct, accountState, tx, notifyAdmins, sellerInfo}),
  createConversationRoutes({...shared, hash}),
  createProductRoutes({...shared, session, images, amount, tx, quota, publicProduct, notifyAdmins, sellerInfo}),
  createCategoryRoutes({...shared, tx, audit}),
  createAdminRoutes({...shared, tx, audit, notice, publicProduct}),
  createGrantRoutes({...shared, tx, audit, notice, passwordHash}),
  createAdminConversationRoutes({...shared, audit, requireAuditReason}),
  createSanctionRoutes({...shared, tx, audit, notice}),
  createReportRoutes({...shared, tx, audit, notice, notifyAdmins}),
  createModerationRoutes({...shared, tx, audit, notice, accountState}),
  handleOrderRequest,
 ];
 const server=createServer(async(req,res)=>{const send=(status,data,headers={})=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(data))};try{
  const url=new URL(req.url,'http://localhost');const path=url.pathname;const method=req.method;
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','same-origin');res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  if(!path.startsWith('/api/')){if(method!=='GET')fail(405,'不支持的请求');const files={'/':'index.html','/app.js':'app.js','/messages.js':'messages.js','/accounts.js':'accounts.js','/products.js':'products.js','/orders.js':'orders.js','/admin.js':'admin.js','/style.css':'style.css'};if(!files[path])fail(404,'页面不存在');const ext=files[path].split('.').pop();res.writeHead(200,{'Content-Type':{html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8'}[ext]});res.end(readFileSync(fileURLToPath(new URL('../public/'+files[path],import.meta.url))));return}
  for (const handleRequest of routes) {
   await handleRequest(req, url, send, res);
   if (res.writableEnded) return;
  }
  fail(404,'接口不存在');
 }catch(e){if(e instanceof Failure)return send(e.status,{error:e.message,...(e.code?{code:e.code}:{})});console.error(e);send(500,{error:'服务异常，操作未完成'})}});
 server.requestTimeout=30_000;server.headersTimeout=10_000;
 flushNotifications();
 const interval=setInterval(()=>{try{expire()}catch(e){console.error('timeout job failed',e)}},60000);interval.unref();server.on('close',()=>{clearInterval(interval);db.close()});return {server,db,expire};
}
