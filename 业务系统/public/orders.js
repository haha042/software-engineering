const eventNames = {
  create: '创建订单', accept: '卖家接单', reject: '卖家拒绝', cancel: '买家取消',
  request_cancel: '申请取消', withdraw_cancel: '撤回取消申请', deny_cancel: '拒绝取消申请',
  agree_cancel: '同意取消', deliver: '记录交付', confirm: '提交本人确认', timeout: '超时关闭'
};
const REVIEW_WINDOW = 14 * 24 * 60 * 60 * 1000;
const STAR_TEXTS = {1: '1 星 · 很不满意', 2: '2 星 · 不太满意', 3: '3 星 · 一般', 4: '4 星 · 比较满意', 5: '5 星 · 非常满意'};
const CANCEL_RESULTS = {pending: '待回应', agreed: '已同意', denied: '已拒绝', withdrawn: '已撤回'};

function orderBtn(o, a, t) {
  const pending = ['withdraw_cancel','deny_cancel','agree_cancel'].includes(a)
    ? o.cancelRequests?.find(request=>request.status==='pending') : null;
  return `<button data-order="${o.id}:${a}${pending ? ':'+pending.id : ''}">${t}</button>`;
}

// 订单详情补充区块：目标图片、交换双方物品、取消申请审计、交付与评价。
// 图片优先读订单侧副本；旧订单无副本时明示「兼容视图」，不冒充历史原图版本。
async function detailExtras(o, {api, user, e}) {
  const parts = [];
  const legacy = o.snapshotImageSource === 'product_legacy';
  let urls = o.snapshotImages || [];
  if (legacy) {
    try { urls = (await api('/products/' + o.product_id)).images || []; } catch { urls = []; }
  }
  const imageTitle = legacy && urls.length ? '当前商品图，仅供参考' : '下单时的目标图片';
  const imageHint = legacy ? '<p class="muted">这笔旧订单未保存下单时的图片。</p>' : '';
  const imageAlt = legacy ? '当前商品图' : '下单时的目标图片';
  parts.push(`<div class="delivery-location"><strong>${imageTitle}</strong>${imageHint}<div class="offer-gallery">${urls.length ? urls.map((url, i) => `<img src="${e(url)}" alt="${imageAlt}${i + 1}" loading="lazy">`).join('') : '<p class="muted">暂无图片</p>'}</div></div>`);

  if (o.offer) {
    const seller = user.id === o.seller_id;
    const item = (p, images, condition) => `<section class="exchange-item"><div class="exchange-item-copy"><h2>${e(p.title)}</h2><p class="muted">成色：${e(condition)}</p><p class="offer-description">${e(p.description)}</p></div><div class="offer-gallery">${images.length ? images.map((url, i) => `<img src="${e(url)}" alt="${e(p.title)}，图片${i + 1}" loading="lazy">`).join('') : '<p class="muted">暂无物品图片</p>'}</div></section>`;
    parts.push(`<p class="exchange-intro">${seller ? '对方希望用：' : '您希望用：'}</p>${item(o.offer, o.offer.images, o.offer.condition)}<div class="exchange-divider"><span aria-hidden="true">⇅</span><strong>${seller ? '来交换您的' : '来交换对方的'}</strong></div>${item(o.snapshot, urls, o.snapshot.condition_text)}<p class="muted">物品文字信息以下单时保存的约定为准。</p>`);
  }

  if (o.delivery) {
    const d = JSON.parse(o.delivery);
    if (d.items) {
      parts.push(`<div class="delivery-location"><strong>交换交付的双方物品</strong><p>卖家交付：${e(d.items.seller.title)}（${e(d.items.seller.condition)}）</p><p>买家交付：${e(d.items.buyer.title)}（${e(d.items.buyer.condition)}）</p><small>${new Date(d.occurredAt).toLocaleString()}</small></div>`);
    }
  }

  if (o.cancelRequests?.length) {
    const rows = o.cancelRequests.map(cr => `<div>#${cr.id} · ${cr.requested_by === user.id ? '我' : '对方'}申请 · ${new Date(cr.requested_at).toLocaleString()} · ${e(cr.reason)} · ${e(CANCEL_RESULTS[cr.status] || cr.status)}${cr.responded_at ? ` · 回应于 ${new Date(cr.responded_at).toLocaleString()}` : ''}</div>`).join('');
    parts.push(`<div class="delivery-location"><strong>取消申请记录（编号 / 时间 / 操作者）</strong>${rows}</div>`);
  }

  if (['pending', 'delivery', 'confirmation'].includes(o.status)) {
    const peerId = user.id === o.buyer_id ? o.seller_id : o.buyer_id;
    const isBuyer = user.id === o.buyer_id;
    parts.push(`<details class="report-box in-trade-report"><summary>交易中遇到问题？立即举报（保障${isBuyer ? '买家' : '交易'}权益）</summary><p class="muted">确认完成前若发现虚假描述、欺诈或违约风险，可随时举报并由管理员介入核查。</p><form id="orderreportform" data-order-id="${o.id}" data-product-id="${o.product_id}" data-peer-id="${peerId}"><div class="field"><label for="orderReportTarget">举报对象</label><select id="orderReportTarget" name="targetType"><option value="product">本次交易商品（${e(o.snapshot.title)}）</option><option value="user">${isBuyer ? '卖家账号' : '买家账号'}</option></select></div><div class="field"><label for="orderReportType">举报原因</label><select id="orderReportType" name="reasonType"><option value="虚假信息">虚假信息</option><option value="欺诈">欺诈</option><option value="违禁品">违禁品</option><option value="人身攻击">人身攻击</option><option value="其他">其他</option></select></div><div class="field"><label for="orderReportReason">情况说明（5～500字）</label><textarea id="orderReportReason" name="reason" minlength="5" maxlength="500" required placeholder="请描述交易中遇到的问题，便于管理员及时介入"></textarea></div><button type="submit" class="ghost">提交交易中举报</button></form></details>`);
  }

  if (o.status === 'completed') {
    const reviews = o.reviews || [];
    const cards = reviews.map(r => `<section class="panel review-card"><div class="row"><strong>${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</strong><span class="muted">${new Date(r.created_at).toLocaleString()}</span></div><p>${e(r.content)}</p>${r.reply ? `<p class="muted">对方回复：${e(r.reply)}</p>` : r.reviewee_id === user.id ? `<button data-order-reply="${o.id}:${r.id}">回复一次</button>` : ''}</section>`).join('');
    const mine = reviews.some(r => r.reviewer_id === user.id);
    const within = o.completed_at && Date.now() - o.completed_at <= REVIEW_WINDOW;
    const reviewForm = `<form id="orderreviewform" class="review-form" data-order-id="${o.id}"><div class="field"><label>点击星星评分</label><input type="hidden" name="rating" value="5"><div class="star-picker" role="radiogroup" aria-label="选择评分（1到5星）">${[1, 2, 3, 4, 5].map(n => `<button type="button" class="star-btn is-active" data-star="${n}" role="radio" aria-checked="${n === 5 ? 'true' : 'false'}" aria-label="${n} 星">★</button>`).join('')}<span class="star-label muted">${STAR_TEXTS[5]}</span></div></div><div class="field"><label for="orderReviewContent">评价内容（1～500字，提交后不可修改或删除）</label><textarea id="orderReviewContent" name="content" minlength="1" maxlength="500" required placeholder="写下你的真实交易体验，例如物品成色、沟通与交货体验"></textarea></div><button type="submit" class="primary">提交评价</button></form>`;
    parts.push(`<div class="delivery-location"><strong>交易评价</strong>${cards || '<p class="muted">暂无评价</p>'}${!mine && within ? reviewForm : !mine ? '<p class="muted">已完成超过14天，不能再评价。</p>' : ''}</div>`);
  }
  return parts.join('');
}

export async function renderOrderPage({page, user, api, e, heading, emptyState, label, money}) {
  let html = '';
  if (page === 'notifications') {
    const ns = await api('/notifications');
    const unreadCount = ns.filter(n => !n.read_at).length;
    const toolbar = unreadCount ? `<div class="fav-toolbar"><span class="muted">共有 ${unreadCount} 条未读通知</span><button type="button" class="ghost" data-action="read-all-notifications">全部标为已读</button></div>` : '';
    html = heading('站内通知') + toolbar + `<section class="panel">${ns.map(n => `<div class="notice row${n.read_at ? '' : ' notice-unread'}"><div>${n.read_at ? '' : '<span class="badge" data-status="pending">未读</span> '}${e(n.message)}<p class="muted">${new Date(n.created_at).toLocaleString()}</p></div><button class="ghost" data-read="${n.id}" ${n.read_at ? 'disabled' : ''}>${n.read_at ? '已读' : '标记已读'}</button></div>`).join('') || '暂无通知。'}</section>`;
  }
  if (page === 'orders' || /^orders\/\d+$/.test(page)) {
    const orders = await api('/orders');
    const detail = page !== 'orders';
    const os = detail ? orders.filter(o => o.id === Number(page.split('/')[1])) : orders;
    if (detail && !os.length) throw Error('订单不存在或你无权查看');
    html = detail
      ? heading('订单详情', '核对交换物品与交易约定，再决定是否接单。') + `<div class="actions"><button data-page="orders">返回订单列表</button></div>`
      : heading('交易订单');
    const extras = detail ? await detailExtras(os[0], {api, user, e}) : '';
    html += os.map(o => `<section class="panel order-card ${detail && o.offer ? 'exchange-pair' : ''}" ${!detail ? `data-order-detail="${o.id}" tabindex="0" role="group" aria-label="订单${o.id}，${e(o.snapshot.title)}，按回车查看详情"` : ''}><div class="row"><h2>#${o.id} ${e(o.snapshot.title)}</h2><span class="badge" data-status="${e(o.status)}">${o.status === 'pending' ? '待卖家确认' : label(o.status)}</span></div>${extras}<p>我是${user.id === o.buyer_id ? '买家' : '卖家'} · ${money(o.snapshot.price)}</p>${o.offer && !detail ? `<p>交换提供：${e(o.offer.title)} · 差价${money(o.topup)} · ${o.topup === 0 ? '无须补差价' : o.payer === 'seller' ? '卖家付款' : '买家付款'}</p>` : ''}<div class="delivery-location"><strong>建议交货地点</strong><p>${e(o.snapshot.delivery_location || '尚未填写，请与对方协商')}</p></div>${o.delivery ? `<div class="delivery-location"><strong>实际交付记录</strong><p>${e(JSON.parse(o.delivery).location)}</p><p>${e(JSON.parse(o.delivery).note)}</p><small>${new Date(JSON.parse(o.delivery).occurredAt).toLocaleString()}</small></div>` : ''}<p class="muted">截止：${new Date(o.deadline).toLocaleString()}；买家${o.buyer_confirmed ? '已' : '未'}确认 / 卖家${o.seller_confirmed ? '已' : '未'}确认</p>${o.cancel_status ? `<p>取消申请：${e(CANCEL_RESULTS[o.cancel_status] || o.cancel_status)} · ${e(o.cancel_reason)}</p>` : ''}${o.reject_reason ? `<p>拒单原因：${e(o.reject_reason)}</p>` : ''}<div class="actions ${detail ? 'order-detail-actions' : ''}"><button data-contact-order="${o.id}">联系对方</button>${o.status === 'pending' ? user.id === o.seller_id ? orderBtn(o, 'accept', '接单') + orderBtn(o, 'reject', '拒绝（需填原因）') : orderBtn(o, 'cancel', '取消') : ''}${o.status === 'delivery' ? o.cancel_status === 'pending' ? user.id === o.cancel_by ? orderBtn(o, 'withdraw_cancel', '撤回申请') : orderBtn(o, 'agree_cancel', '同意取消') + orderBtn(o, 'deny_cancel', '拒绝取消') : orderBtn(o, 'request_cancel', '申请取消') + (user.id === o.seller_id ? orderBtn(o, 'deliver', '记录交付') : '') : ''}${o.status === 'confirmation' ? orderBtn(o, 'confirm', '提交本人完成确认') : ''}</div><div class="muted order-events" aria-label="订单操作记录">${o.events.map(ev => `<div>${e(eventNames[ev.action] || ev.action)} · ${e(ev.detail)} · ${new Date(ev.created_at).toLocaleString()}</div>`).join('')}</div></section>`).join('');
    if (!os.length) html += emptyState('每一笔流转，都从发现开始', '目前没有交易订单。先去发现闲置，找到需要的物品。');
  }
  return html;
}

export async function readNotification(id, {api, render}) {
  await api('/notifications/' + id + '/read', 'POST');
  return render();
}

export async function readAllNotifications({api, toast, render}) {
  const r = await api('/notifications/read-all', 'POST');
  toast(r.updated ? `已将 ${r.updated} 条通知标为已读` : '当前没有未读通知');
  return render();
}

export async function submitOrderReport({form, api, toast}) {
  const orderId = Number(form.dataset.orderId);
  const targetType = form.elements.targetType.value;
  const targetId = Number(targetType === 'product' ? form.dataset.productId : form.dataset.peerId);
  const reasonType = form.elements.reasonType.value;
  const reason = form.elements.reason.value.trim();
  const r = await api('/reports', 'POST', {targetType, targetId, orderId, reasonType, reason});
  form.reset();
  const box = form.closest('details');
  if (box) box.open = false;
  toast(r.merged ? '已并入你 7 天内的同原因举报' : '交易中举报已提交，管理员将尽快介入核查');
}

export async function updateOrder(order, {api, toast, render}) {
  const [id, action, cancelRequestId] = order.split(':');
  const data = {action};
  if (cancelRequestId) data.cancelRequestId = Number(cancelRequestId);
  if (action === 'reject') {
    data.reason = prompt('请填写拒绝原因（必填）');
    if (!data.reason || !data.reason.trim()) { toast('拒绝原因不能为空', 'error'); return; }
  }
  if (action === 'request_cancel') {
    data.reason = prompt('取消原因');
    if (!data.reason) return;
  }
  if (action === 'deliver') {
    data.location = prompt('实际交付地点');
    if (!data.location) return;
    data.note = prompt('交付说明，交换须说明全部物品');
    if (!data.note) return;
    data.occurredAt = Date.now();
    const current = (await api('/orders')).find(x => x.id === Number(id));
    if (current?.offer) {
      if (!confirm('请逐件确认：卖家物品「' + current.snapshot.title + '」已当面交付？')) return;
      if (!confirm('请逐件确认：买家提供的「' + current.offer.title + '」已当面交付？')) return;
      data.items = {seller: {delivered: true}, buyer: {delivered: true}};
    }
  }
  await api('/orders/' + id + '/action', 'POST', data);
  toast('订单已更新');
  return render();
}

// 同一账号与商品的下单请求，在结果确定前保留第一次提交的参数。
const activeOrders = new Set();
const pendingOrders = new Map();

function storedIntent(key, mode, operation) {
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open('campus-order-intents',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('intents');
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      const tx=db.transaction('intents',mode);
      const request=operation(tx.objectStore('intents'),key);
      tx.oncomplete=()=>{db.close();resolve(request.result);};
      tx.onabort=()=>{db.close();reject(tx.error);};
    };
  });
}

export async function pendingOrder(userId,productId) {
  const key = 'campus.orderIntent.' + userId + '.' + productId;
  if (pendingOrders.has(key)) return pendingOrders.get(key);
  try {
    const value=JSON.parse(sessionStorage.getItem(key) || 'null');
    if (value) return value;
  } catch {}
  try {
    return await storedIntent(key,'readonly',(store,k)=>store.get(k));
  } catch {
    return undefined;
  }
}

export async function placeOrder({$, api, files, toast, navigate, render, user, selected, productVersion}) {
  if (!user) return navigate('auth');
  const storageKey = 'campus.orderIntent.' + user.id + '.' + selected;
  if (activeOrders.has(storageKey)) return;
  activeOrders.add(storageKey);
  try {
    let data = await pendingOrder(user.id,selected);
    if (!data) {
      if (!Number.isSafeInteger(productVersion) || productVersion < 1) {
        throw Error('请刷新商品详情后重新确认');
      }
      data = {productId:selected, requestKey:crypto.randomUUID(), productVersion};
      if ($('#offerform')) {
        if (!$('#offerform').reportValidity()) return;
        data.offer = {
          title: $('#offerTitle').value,
          description: $('#offerDescription').value,
          condition: $('#offerCondition').value,
          images: await files('#offerImages')
        };
        data.topup = Number($('#topup').value);
        data.payer = $('#payer').value;
      }
      try {
        sessionStorage.setItem(storageKey,JSON.stringify(data));
      } catch {
        try {
          await storedIntent(storageKey,'readwrite',(store,key)=>store.put(data,key));
        } catch {
          throw Error('无法保存下单重试数据，请允许浏览器存储或减少图片后重试');
        }
      }
      pendingOrders.set(storageKey,data);
    }
    const clearIntent = async ()=>{
      pendingOrders.delete(storageKey);
      try { sessionStorage.removeItem(storageKey); } catch {}
      if (typeof indexedDB !== 'undefined') {
        try { await storedIntent(storageKey,'readwrite',(store,key)=>store.delete(key)); } catch {}
      }
    };
    try {
      await api('/orders','POST',data);
    } catch (error) {
      const definitive = error.status >= 400 && error.status < 500 && ![401,403,408,429].includes(error.status);
      if (definitive) await clearIntent();
      if (error.code === 'PRODUCT_VERSION_STALE') await render?.();
      if (!definitive) toast('下单结果未确认，再次提交会沿用原参数','error');
      throw error;
    }
    await clearIntent();
    toast('下单成功，目标已锁定');
    return navigate('orders');
  } finally {
    activeOrders.delete(storageKey);
  }
}

export function selectStar(button) {
  const n = Number(button.dataset.star);
  const picker = button.closest('.star-picker');
  const form = button.closest('form');
  if (!picker || !form || !Number.isInteger(n) || n < 1 || n > 5) return;
  form.elements.rating.value = String(n);
  picker.querySelectorAll('.star-btn').forEach(btn => {
    const val = Number(btn.dataset.star);
    btn.classList.toggle('is-active', val <= n);
    btn.setAttribute('aria-checked', val === n ? 'true' : 'false');
  });
  const label = picker.querySelector('.star-label');
  if (label) label.textContent = STAR_TEXTS[n] || `${n} 星`;
}

export async function submitOrderReview(target, {api, toast, render}) {
  const isForm = target && typeof target === 'object' && target.dataset;
  const id = isForm ? target.dataset.orderId : target;
  let rating, content;
  if (isForm) {
    rating = Number(target.elements.rating.value);
    content = target.elements.content.value.trim();
  } else {
    const raw = prompt('评分（1～5 星，提交后不可修改或删除）');
    if (raw === null) return;
    rating = Number(raw);
    content = (prompt('评价内容（必填）') || '').trim();
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) { toast('请选择 1～5 星评分', 'error'); return; }
  if (!content) { toast('评价内容不能为空', 'error'); return; }
  await api('/orders/' + id + '/reviews', 'POST', {rating, content});
  toast('评价已提交');
  return render();
}

export async function replyOrderReview(value, {api, toast, render}) {
  const [orderId, reviewId] = value.split(':');
  const content = prompt('回复内容（每条评价仅可回复一次）');
  if (!content || !content.trim()) { toast('回复内容不能为空', 'error'); return; }
  await api('/orders/' + orderId + '/reviews/' + reviewId + '/reply', 'POST', {content});
  toast('回复已提交');
  return render();
}
