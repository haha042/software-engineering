// 账号处置策略：7 天限制到期自动恢复；30 天封禁到期保持拦截，待管理员复核（VT-34）。
// 状态字段在 users 上（见 database.js 的迁移），本模块与 app.js 共用同一策略配置。
export const SANCTION_POLICIES = Object.freeze({
  limited: Object.freeze({ days: 7, autoLift: true, revokeSessions: false, blockLogin: false, untilColumn: 'limited_until', expiredState: 'normal' }),
  banned: Object.freeze({ days: 30, autoLift: false, revokeSessions: true, blockLogin: true, untilColumn: 'banned_until', expiredState: 'ban_expired' }),
});

export function createSanctionRoutes({ db, now, auth, body, fail, text, tx, audit, notice }) {
  const DAY = 24 * 60 * 60 * 1000;
  const findUser = id => db.prepare('SELECT id,username,role,status,limited_until,banned_until FROM users WHERE id=?').get(id);
  const stateOf = u => {
    const policy = SANCTION_POLICIES[u.status];
    if (!policy) return 'normal';
    return Number(u[policy.untilColumn] || 0) > now() ? u.status : policy.expiredState;
  };
  // 到期处理：仅自动恢复策略允许 autoLift 的处置（如 limited）；封禁到期保留给管理员复核。
  const sweep = () => {
    const t = now();
    for (const [status, policy] of Object.entries(SANCTION_POLICIES)) {
      if (!policy.autoLift) continue;
      db.prepare(
        `UPDATE users SET status='normal',limited_until=0,banned_until=0,status_reason='' ` +
          `WHERE status=? AND ${policy.untilColumn}>0 AND ${policy.untilColumn}<=?`
      ).run(status, t);
    }
  };

  return async function handleSanctionRequest(req, url, send) {
    const path = url.pathname;
    const method = req.method;

    // 处置列表：管理员查看当前处于限制/封禁的账号，便于核对到期时间。
    if (path === '/api/admin/sanctions' && method === 'GET') {
      const actor = auth(req, 'admin');
      sweep();
      const rows = db.prepare("SELECT id,username,certified,status,limited_until,banned_until,status_reason FROM users WHERE status<>'normal' ORDER BY id DESC").all()
        .map(u => {
          const state = stateOf(u);
          return { ...u, state, pendingReview: state === 'ban_expired' };
        })
        .sort((a, b) => Number(b.pendingReview) - Number(a.pendingReview) || b.id - a.id);
      audit(actor.id, 'read_sanctions', 'users', `count=${rows.length}`);
      return send(200, rows);
    }

    const match = path.match(/^\/api\/admin\/users\/(\d+)\/sanction$/);
    if (match && method === 'POST') {
      const actor = auth(req, 'admin');
      const b = await body(req);
      if (!['limit', 'ban', 'lift'].includes(b.action)) fail(400, '处置动作须为限制、封禁或解除');
      const reason = text(b.reason, 5, 200);
      const user = findUser(Number(match[1]));
      if (!user) fail(404, '账号不存在');
      if (user.id === actor.id) fail(409, '不能处置自己的账号');
      if (user.role === 'admin') fail(409, '不能处置管理员账号，请先撤销其权限');

      if (b.action === 'lift') {
        tx(() => {
          db.prepare("UPDATE users SET status='normal',limited_until=0,banned_until=0,status_reason='' WHERE id=?").run(user.id);
          const event = audit(actor.id, 'lift_sanction', user.id, reason).lastInsertRowid;
          notice(user.id, 'account:'+event, '账号处置已解除');
        });
        return send(200, { id: user.id, state: 'normal' });
      }

      // 限制与封禁都写绝对到期时间；再次处置按新截止时间重算，不叠加。
      const banned = b.action === 'ban';
      const policy = banned ? SANCTION_POLICIES.banned : SANCTION_POLICIES.limited;
      if (stateOf(user) === (banned ? 'banned' : 'limited')) fail(409, banned ? '该账号已处于封禁状态' : '该账号已处于限制状态');
      const until = now() + policy.days * DAY;
      tx(() => {
        if (banned) {
          db.prepare("UPDATE users SET status='banned',banned_until=?,limited_until=0,status_reason=? WHERE id=?").run(until, reason, user.id);
          // 封禁立刻生效：清空会话，旧 cookie 下一次请求就会被拒。
          if (policy.revokeSessions) db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
          const event = audit(actor.id, 'ban_account', user.id, reason).lastInsertRowid;
          notice(user.id, 'account:'+event, `你的账号已被封禁 ${policy.days} 天。依据：${reason}`);
        } else {
          db.prepare("UPDATE users SET status='limited',limited_until=?,banned_until=0,status_reason=? WHERE id=?").run(until, reason, user.id);
          // 限制不踢下线：仍可登录、浏览、履约存量订单，只是不能新增交易。
          const event = audit(actor.id, 'limit_account', user.id, reason).lastInsertRowid;
          notice(user.id, 'account:'+event, `你的账号被限制 ${policy.days} 天，期间不能发布商品或下单。依据：${reason}`);
        }
      });
      return send(200, { id: user.id, state: banned ? 'banned' : 'limited', until });
    }
  };
}
