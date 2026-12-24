let reportFilter = 'pending';

export async function renderAdminPage({page, user, api, e, heading, emptyState, label, money}) {
  let html = '';
  if(page==='admin-audit'){
    const qs=new URLSearchParams({limit:'50'});
    if(auditFilter.action)qs.set('action',auditFilter.action);
    if(auditFilter.actor)qs.set('actor',auditFilter.actor);
    const rows=await api('/admin/audit?'+qs.toString());
    html=heading('审计留痕','只读记录：管理员的操作与关键查询都会写在这里，不可删除。')+`<section class="panel"><a href="#admin">返回管理工作台</a><form id="auditfilter" class="filters"><div class="field"><label for="auditAction">动作</label><input id="auditAction" name="action" value="${e(auditFilter.action)}" placeholder="如 ban_account"></div><div class="field"><label for="auditActor">操作人</label><input id="auditActor" name="actor" value="${e(auditFilter.actor)}" placeholder="用户名"></div><button type="submit">查询</button> <button type="button" data-audit-reset>清空条件</button></form>${rows.length?`<table class="table"><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>详情</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${new Date(r.created_at).toLocaleString()}</td><td>${e(r.actor||'系统')}</td><td>${e(r.action)}</td><td>${e(String(r.target??''))}</td><td>${e(r.detail||'')}</td></tr>`).join('')}</tbody></table>`:'<p>没有匹配的审计记录。</p>'}</section>`;
  }
  if(/^admin-statistics(?:\/week)?$/.test(page)){
    const period=page.endsWith('/week')?'week':'day';
    const {products,buckets}=await api('/admin/statistics?period='+period);
    const breakdown=rows=>rows.map(row=>e(label(row.name))+' '+row.count).join('、')||'暂无数据';
    html=heading('运营统计','北京时间 · 周一为每周起点')+`<section class="panel">
      <p><a href="#admin">返回管理工作台</a></p>
      <p><a href="#admin-statistics" ${period==='day'?'aria-current="page"':''}>按日</a> ·
      <a href="#admin-statistics/week" ${period==='week'?'aria-current="page"':''}>按周</a></p>
      <h2>商品现状</h2>
      <dl><dt>状态</dt><dd>${breakdown(products.statuses)}</dd>
      <dt>分类</dt><dd>${breakdown(products.categories)}</dd>
      <dt>交易方式</dt><dd>${breakdown(products.tradeTypes)}</dd></dl>
      <h2>订单和用户</h2>
      <p>订单按创建时间归组。学生按注册时间归组，认证数取组内当前已认证人数，封禁数与举报数取组内新增次数。</p>
      <div style="overflow-x:auto"><table>
        <thead><tr><th scope="col">起始日期</th><th scope="col">订单</th><th scope="col">订单状态</th>
        <th scope="col">注册</th><th scope="col">认证</th><th scope="col">封禁</th><th scope="col">举报</th></tr></thead>
        <tbody>${buckets.map(row=>`<tr><th scope="row">${e(row.date)}</th>
          <td>${row.orders}</td><td>${breakdown(row.orderStatuses.map(({status,count})=>({name:status,count})))}</td>
          <td>${row.registered}</td><td>${row.certified}</td><td>${row.banned??'暂无统计来源'}</td><td>${row.reports??0}</td></tr>`).join('')}</tbody>
      </table></div></section>`;
  }
  if(page==='admin-users'){
    const {users}=await api('/admin/users');
    html=heading('账号管理',`共 ${users.length} 个账号，包含管理员和未认证学生。`)+`<section class="panel"><a href="#admin">返回管理工作台</a><div class="field"><label for="accountSearch">搜索用户名或昵称</label><input id="accountSearch" type="search" placeholder="输入用户名或昵称"></div><div id="accountList">${users.map(u=>`<article class="notice" data-account-name="${e((u.username+' '+u.nickname).toLowerCase())}"><div class="row"><h2>${e(u.nickname||u.username)}</h2><a href="#admin-users/${u.id}">查看账号详情</a></div><p>账号 #${u.id} · ${e(u.username)} · ${u.role==='admin'?'管理员':'学生'} · ${u.certified?'已认证':label(u.certification_status||'未申请认证')}</p><p class="muted">注册于 ${new Date(u.created_at).toLocaleString()} · 发布 ${u.product_count} 件 · 订单 ${u.order_count} 笔</p></article>`).join('')}</div><p id="accountSearchEmpty" hidden role="status">没有匹配的账号。</p></section>`;
  }
  if(/^admin-users\/\d+$/.test(page)){
    const {account:a,certifications,counts}=await api('/admin/users/'+Number(page.split('/')[1]));
    html=heading('账号详情',a.username)+`<section class="panel"><a href="#admin-users">返回账号列表</a><h2>基本资料</h2>${a.avatar?`<img class="avatar avatar-large" src="${e(a.avatar)}" alt="${e(a.username)}的头像">`:' <p>尚未设置头像</p>'}<dl><dt>账号编号</dt><dd>${a.id}</dd><dt>用户名</dt><dd>${e(a.username)}</dd><dt>昵称</dt><dd>${e(a.nickname||'未填写')}</dd><dt>简介</dt><dd>${e(a.bio||'未填写')}</dd><dt>角色</dt><dd>${a.role==='admin'?'管理员':'学生'}</dd><dt>校园认证</dt><dd>${a.certified?'已认证':'未认证'}</dd><dt>注册时间</dt><dd>${new Date(a.created_at).toLocaleString()}</dd><dt>登录状态</dt><dd>${a.locked_until>Date.now()?'登录锁定至 '+new Date(a.locked_until).toLocaleString():'未锁定'} · 连续失败 ${a.failed_attempts} 次</dd><dt>密码</dt><dd>已设置</dd><dt>业务记录</dt><dd>发布 ${counts.products} 件 · 订单 ${counts.orders} 笔</dd></dl><p class="muted">手机号、邮箱尚未采集。当前页面提供信息查看。</p></section><section class="panel"><h2>认证申请历史</h2>${certifications.map(c=>`<article class="notice"><h3>${e(c.real_name)} · ${e(c.student_no)}</h3><p>${label(c.status)} · 申请于 ${new Date(c.created_at).toLocaleString()}</p><p>审核人：${e(c.reviewer_name||'尚未审核')} ${c.reviewed_at?' · '+new Date(c.reviewed_at).toLocaleString():''}</p>${c.reason?`<p>审核理由：${e(c.reason)}</p>`:''}</article>`).join('')||'<p>暂无认证申请。</p>'}</section><section class="panel"><h2>权限与账号恢复</h2><p class="muted">授权变更立即生效；撤销、恢复与重置密码都需要填写原因，操作会写入审计留痕。</p>${a.role==='admin'?`<button data-grant="${a.id}:revoke">撤销管理员权限</button>`:`<button data-grant="${a.id}:grant">设为管理员</button> <button class="ghost" data-sanction="${a.id}:limit">限制 7 天</button> <button class="ghost" data-sanction="${a.id}:ban">封禁 30 天</button>`} ${a.locked_until>Date.now()?`<button data-unlock="${a.id}">解除登录锁定</button>`:'<span class="muted">当前未处于登录锁定状态。</span>'} <button data-pwd="${a.id}">重置登录密码</button></section>`;
  }
  if(page==='admin'){
    if(user.role!=='admin')throw Error('需要管理员权限');
    const [q,badges]=await Promise.all([api('/admin/queue'),api('/admin/badges')]);
    const pill=n=>n>0?` <span class="unread-count" aria-label="${n} 项待处理">${n>99?'99+':n}</span>`:'';
    html=`<section class="panel"><a href="#admin-users">账号管理 →</a> · <a href="#admin-statistics">运营统计</a> · <a href="#admin-reports">举报处理${pill(badges.reports)}</a> · <a href="#admin-sanctions">账号处罚${pill(badges.banExpired)}</a> · <a href="#admin-audit">审计留痕</a> · <a href="#admin-categories">分类维护 →</a></section>`+heading('人工审核工作台','请在线下核验身份后审核。审核操作在服务端验证管理员权限。')+`<section class="panel"><h2>身份审核${pill(q.certifications.length)}</h2>${q.certifications.map(c=>`<div class="notice"><b>${e(c.real_name)} · ${e(c.student_no)}</b><p>${e(c.username)}</p><button data-review="certifications:${c.id}:approve">已线下核验，通过</button> <button data-review="certifications:${c.id}:reject">驳回</button></div>`).join('')||'暂无待审申请'}</section><section class="panel"><h2>商品审核${pill(q.products.length)}</h2>${q.products.map(p=>`<div class="notice"><h3>${e(p.title)}</h3><p>${e(p.description)}</p>${p.images.map(url=>`<img src="${url}" alt="审核图片" class="review-image" loading="lazy">`).join('')}<p>${label(p.trade_type)} · ${money(p.price)}</p><button data-review="products:${p.id}:approve">通过</button> <button data-review="products:${p.id}:reject">驳回</button></div>`).join('')||'暂无待审商品'}</section>`
  }
  if(page==='admin-sanctions'){
    if(user.role!=='admin')throw Error('需要管理员权限');
    const rows=await api('/admin/sanctions');
    const stateLabel=s=>s==='ban_expired'?'封禁已满期 · 待复核':s==='banned'?'封禁中（30天）':'限制中（7天）';
    const stateAttr=s=>s==='ban_expired'?'pending':s==='banned'?'rejected':'off';
    html=heading('账号处罚与封禁复核','限制到期自动恢复；封禁满期后需管理员复核解除（置顶显示）。')+`<section class="panel"><p><a href="#admin">返回管理工作台</a></p>${rows.length?rows.map(u=>`<article class="notice${u.pendingReview?' sanction-expired':''}"><div class="row"><h3>${e(u.username)}（#${u.id}）</h3><span class="badge" data-status="${stateAttr(u.state)}">${stateLabel(u.state)}</span></div><p class="muted">截止时间：${new Date(u.state==='limited'?u.limited_until:u.banned_until).toLocaleString()}</p><p>依据：${e(u.status_reason||'无')}</p><div class="actions"><button data-sanction="${u.id}:lift">${u.pendingReview?'复核解除':'提前解除'}</button>${u.pendingReview?` <button class="ghost" data-sanction="${u.id}:ban">继续封禁 30 天</button>`:''}</div></article>`).join(''):'<p>当前没有处于限制、封禁或待复核状态的账号。</p>'}</section>`;
  }
  if(page==='admin-reports'){
    if(user.role!=='admin')throw Error('需要管理员权限');
    const rows=await api('/admin/reports?status='+encodeURIComponent(reportFilter));
    const tab=(k,t)=>`<button type="button" class="${reportFilter===k?'primary':'ghost'}" data-report-filter="${k}">${t}</button>`;
    html=heading('举报处理','核实后记录处置结论并通知举报人；处置记录不可删除。')+`<section class="panel"><p><a href="#admin">返回管理工作台</a></p><div class="actions">${tab('pending','待处理')} ${tab('handled','已处理')} ${tab('all','全部')}</div>${rows.length?rows.map(r=>`<article class="notice"><div class="row"><h3>举报 #${r.id} · ${e(r.reason_type)}</h3><span class="badge" data-status="${r.status==='pending'?'pending':'approved'}">${r.status==='pending'?'待处理':'已处理'}</span></div><p class="muted">举报人：${e(r.reporter)} · 对象：${r.target_type==='product'?'商品':'用户'} #${r.target_id}${r.target?'（'+e(r.target.label)+'）':''} · 证据 ${r.evidence_count} 条 · ${new Date(r.created_at).toLocaleString()}</p><p>${e(r.reason)}</p>${r.status==='pending'?`<div class="actions"><button data-report-handle="${r.id}:uphold">判定成立</button> <button class="ghost" data-report-handle="${r.id}:dismiss">判定不成立</button></div>`:`<p class="muted">处置结论：${e(r.result||'')}</p>`}</article>`).join(''):'<p>当前筛选下没有举报记录。</p>'}</section>`;
  }
  if(page==='admin-categories'){
    if(user.role!=='admin')throw Error('需要管理员权限');
    const {categories}=await api('/admin/categories');
    html=heading('分类维护','单级分类。停用后旧商品仍保留原分类名，只是发布和编辑时不能再选。')+`<section class="panel"><a href="#admin">返回管理工作台</a></section><section class="panel"><h2>新增分类</h2><form id="categoryform"><div class="field"><label for="categoryName">分类名称</label><input id="categoryName" name="name" maxlength="20" required placeholder="如：书籍教材"></div><div class="field"><label for="categorySort">排序值（小的排前面）</label><input id="categorySort" name="sort" type="number" value="0" min="0" max="9999"></div><button type="submit">新增分类</button></form></section><section class="panel"><h2>全部分类</h2>${categories.map(c=>`<article class="notice"><div class="row"><h3>${e(c.name)}</h3><span class="badge">${c.status==='active'?'启用中':'已停用'}</span></div><p class="muted">排序 ${c.sort} · 关联商品 ${c.product_count} 件${c.disabled_at?' · 停用于 '+new Date(c.disabled_at).toLocaleString():''}</p><button data-cat="rename:${c.id}">重命名</button> <button data-cat="${c.status==='active'?'disable':'enable'}:${c.id}">${c.status==='active'?'停用':'启用'}</button></article>`).join('')||'<p>还没有分类，先新增一个。</p>'}</section>`;
  }
  return html;
}

export async function saveCategory({$,api,toast,render}) {
  const name=$('#categoryName').value.trim();
  const sort=Number($('#categorySort').value||0);
  if(!name)throw Error('请填写分类名称');
  await api('/admin/categories','POST',{name,sort});
  toast('分类已新增');
  return render();
}

export async function categoryAction(spec, {api, toast, render}) {
  const [action,id]=spec.split(':');
  if(action==='rename'){
    const name=prompt('新的分类名称（1～20 个字符）');
    if(!name)return;
    await api('/admin/categories/'+id,'PATCH',{name});
    toast('已重命名');
    return render();
  }
  await api('/admin/categories/'+id,'PATCH',{status:action==='disable'?'disabled':'active'});
  toast(action==='disable'?'已停用，旧商品不受影响':'已启用');
  return render();
}

export async function reviewItem(review, {api, toast, render}) {
  const [kind,id,action]=review.split(':');
  const reason=action==='reject'?prompt('驳回理由'):'';
  if(action==='reject'&&!reason)return;
  if(kind==='certifications'&&action==='approve'&&!confirm('确认你已在线下核验该学生的姓名、学号及在读身份？'))return;
  await api(`/admin/${kind}/${id}`,'POST',{
    action,reason,offlineVerified:kind==='certifications'&&action==='approve'
  }
  );
  toast('审核已保存');
  return render()
}

export function filterAccounts(target, $) {
  const query=target.value.trim().toLowerCase();let visible=0;
  document.querySelectorAll('[data-account-name]').forEach(row=>{row.hidden=!row.dataset.accountName.includes(query);if(!row.hidden)visible++;});
  $('#accountSearchEmpty').hidden=visible>0;
}

// A08：管理员授权、账号恢复与审计查询的前端入口。
const auditFilter={action:'',actor:''};

export async function grantAction(target,{api,toast,render}){
  const [id,action]=target.split(':');
  const asking=action==='grant'?'授权备注（可留空）':'撤销原因（可留空）';
  const note=prompt(asking);
  if(note===null)return;
  if(action==='revoke'&&!confirm('确认撤销该账号的管理员权限？撤销后对方立即失去后台权限。'))return;
  await api(`/admin/users/${id}/grant`,'POST',{action,note});
  toast(action==='grant'?'已授予管理员权限':'已撤销管理员权限');
  return render();
}

export async function unlockAccount(id,{api,toast,render}){
  const reason=prompt('恢复原因（至少 5 个字，会写入审计留痕）');
  if(!reason)return;
  await api(`/admin/users/${id}/restore`,'POST',{reason});
  toast('账号已恢复，可以重新登录');
  return render();
}

// 核验后重置密码：管理员须线下确认身份，再设置新密码；该账号已有会话会被全部撤销。
export async function resetPassword(id,{api,toast,render}){
  const reason=prompt('核验说明（至少 5 个字，会写入审计留痕，例如：本人带学号到值班室核验）');
  if(!reason)return;
  const password=prompt('新密码（8 位以上，需同时包含字母和数字）');
  if(!password)return;
  if(!confirm('确认已完成线下身份核验并重置该学生的密码？已有登录会话将失效。'))return;
  const done=await api(`/admin/users/${id}/password`,'POST',{reason,password,offlineVerified:true});
  toast(`密码已重置，已撤销 ${done.sessionsRevoked||0} 个登录会话`);
  return render();
}

export async function applyAuditFilter({api,toast,render}){
  auditFilter.action=(document.getElementById('auditAction')?.value||'').trim();
  auditFilter.actor=(document.getElementById('auditActor')?.value||'').trim();
  await render();
}

export async function resetAuditFilter({api,toast,render}){
  auditFilter.action='';
  auditFilter.actor='';
  await render();
}

export async function sanctionAction(spec,{api,toast,render}){
  const [id,action]=spec.split(':');
  const label={limit:'限制 7 天',ban:'封禁 30 天',lift:'解除处置'}[action]||action;
  const reason=prompt(`请输入「${label}」的依据（5～200字，将写入审计日志）`);
  if(!reason)return;
  await api(`/admin/users/${id}/sanction`,'POST',{action,reason:reason.trim()});
  toast(`已执行：${label}`);
  await render();
}

export async function handleReportAction(spec,{api,toast,render}){
  const [id,action]=spec.split(':');
  const verdict=action==='uphold'?'成立':'不成立';
  const result=prompt(`请输入判定「${verdict}」的结论与依据（5～500字）`);
  if(!result)return;
  const notifyTarget=action==='uphold'?confirm('是否同时通知被举报方？（不会透露举报人身份）'):false;
  await api(`/admin/reports/${id}`,'POST',{action,result:result.trim(),notifyTarget});
  toast(`举报 #${id} 已判定${verdict}`);
  await render();
}

export async function setReportFilter(status,{render}){
  reportFilter=status;
  await render();
}