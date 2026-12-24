/* =========================================================================
   SmartQA Hub — Frontend Application Controller
   ========================================================================= */

const STATE = {
  user: null, // { id, username, display_name, role, department, contact }
  scenario: "campus", // 'campus' | 'service'
  answerMode: "hybrid", // 'hybrid' | 'strict'
  view: "chat",
  currentSessionId: null,
  sessions: [],
  messages: [],
  kbs: [],
  selectedKbId: null,
  ticketFilter: "all",
  selectedTicketId: null,
  streaming: false,
  abortController: null,
  selectedDislikeReason: "回答不准确",
  pollTimer: null,
};

const QUICK_PROMPTS = {
  campus: [
    { cat: "教务政策", q: "大一想转专业对绩点有什么要求？什么时候报名？" },
    { cat: "校园生活", q: "校园卡丢了怎么挂失，补办要交多少钱？" },
    { cat: "学工资助", q: "大学生医保在外面医院看病怎么报销？" },
    { cat: "后勤服务", q: "宿舍空调或水电坏了怎么报修？电费怎么充值？" },
    { cat: "证明与图书", q: "成绩单在哪里打印？图书馆开放时间是几点？" },
    { cat: "超纲转人工体验", q: "帮我查一下我上个月提交的困难补助审批进度" },
  ],
  service: [
    { cat: "退换货政策", q: "商品支持 7 天无理由退换货吗？退款多久到账？" },
    { cat: "发票管理", q: "怎么申请开具电子发票和增值税专用发票？" },
    { cat: "版本与报价", q: "免费版、专业版和企业私有化版有什么区别？" },
    { cat: "技术支持", q: "调用 API 报错 429 或 401 应该怎么排查？" },
    { cat: "账号安全", q: "账号输错密码被锁定或忘记密码怎么办？" },
    { cat: "人工坐席体验", q: "请帮我转人工客服，我们需要评估企业定制部署" },
  ],
};

const DEPT_OPTIONS = {
  campus: ["教务处", "学生工作处", "后勤保障处", "图书馆", "网络信息中心", "财务处"],
  service: ["售后客服部", "技术支持部", "企业商务部", "账号安全组", "投诉与建议组"],
};

const AGENT_QUICK_REPLIES = {
  campus: [
    "同学您好，经核实您的申请材料目前处于学院复核阶段，预计 2 个工作日内完成审批，请留意智慧校园消息通知。",
    "同学您好，请携带学生证与相关纸质证明于工作日 08:30-17:00 前往师生服务大厅对应窗口办理。",
  ],
  service: [
    "您好！已为您核查账号与订单记录，问题已加急转交技术/售后专员处理，预计今日内通过邮件与您同步结果。",
    "您好！您的配额调整/发票重开申请已审核通过，配置将在 10 分钟内生效，如有疑问欢迎随时反馈。",
  ],
};

// ==================== UTILITIES ====================
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderMarkdown(md) {
  if (!md) return "";
  let html = escapeHtml(md);

  // Code inline
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  // Bold
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Blockquotes (lines starting with &gt;)
  html = html.replace(/^&gt;\s?(.*)$/gm, "<blockquote>$1</blockquote>");
  // Horizontal rule
  html = html.replace(/^---$/gm, "<hr/>");

  // Process blocks for lists & paragraphs
  const lines = html.split("\n");
  const out = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push("</ul>"); inUl = false; }
    if (inOl) { out.push("</ol>"); inOl = false; }
  };

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      closeLists();
      continue;
    }
    if (/^[-*•]\s+/.test(t)) {
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (!inUl) { out.push("<ul>"); inUl = true; }
      out.push(`<li>${t.replace(/^[-*•]\s+/, "")}</li>`);
    } else if (/^\d+\.\s+/.test(t)) {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (!inOl) { out.push("<ol>"); inOl = true; }
      out.push(`<li>${t.replace(/^\d+\.\s+/, "")}</li>`);
    } else if (t.startsWith("<blockquote>") || t === "<hr/>") {
      closeLists();
      out.push(t);
    } else {
      closeLists();
      out.push(`<p>${t}</p>`);
    }
  }
  closeLists();
  return out.join("");
}

function showToast(msg, type = "info") {
  const box = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes("/api/auth/")) {
    showAuthScreen();
    throw new Error(data.error || "登录状态已失效，请重新登录");
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function openModal(id) {
  document.getElementById(id).classList.add("open");
}

function closeModal(id) {
  document.getElementById(id).classList.remove("open");
}

// ==================== AUTHENTICATION & INITIALIZATION ====================
function switchAuthTab(tab) {
  document.querySelectorAll(".auth-tab").forEach((b) => b.classList.toggle("active", b.dataset.authtab === tab));
  document.getElementById("loginForm").style.display = tab === "login" ? "flex" : "none";
  document.getElementById("registerForm").style.display = tab === "register" ? "flex" : "none";
}

function fillDemoLogin(username, password) {
  switchAuthTab("login");
  document.getElementById("loginUsername").value = username;
  document.getElementById("loginPassword").value = password;
}

function showAuthScreen() {
  STATE.user = null;
  if (STATE.pollTimer) {
    clearInterval(STATE.pollTimer);
    STATE.pollTimer = null;
  }
  document.getElementById("authOverlay").classList.remove("hidden");
  document.getElementById("appShell").style.display = "none";
}

function showAppShell() {
  document.getElementById("authOverlay").classList.add("hidden");
  document.getElementById("appShell").style.display = "flex";
}

async function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById("loginUsername").value.trim();
  const password = document.getElementById("loginPassword").value;
  try {
    const res = await api("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    STATE.user = res.user;
    showToast(`欢迎回来，${res.user.display_name}！`, "success");
    await enterAuthenticatedApp();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleRegister(e) {
  e.preventDefault();
  const payload = {
    username: document.getElementById("regUsername").value.trim(),
    display_name: document.getElementById("regDisplayName").value.trim(),
    department: document.getElementById("regDept").value.trim(),
    contact: document.getElementById("regContact").value.trim(),
    password: document.getElementById("regPassword").value,
  };
  try {
    const res = await api("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    STATE.user = res.user;
    showToast(`注册成功，已自动登录为 ${res.user.display_name}`, "success");
    await enterAuthenticatedApp();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleLogout() {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  STATE.currentSessionId = null;
  STATE.messages = [];
  STATE.selectedTicketId = null;
  showAuthScreen();
  showToast("已退出登录，可切换其他账号");
}

function applyRoleUI() {
  const isAdmin = STATE.user?.role === "admin";
  document.querySelectorAll('[data-admin-only="true"]').forEach((el) => {
    el.style.display = isAdmin ? "flex" : "none";
  });

  // User card at bottom of sidebar
  document.getElementById("userDisplayName").textContent = STATE.user?.display_name || "未登录";
  document.getElementById("userAvatarText").textContent = (STATE.user?.display_name || "U").slice(0, 1);
  const roleBadge = document.getElementById("userRoleBadge");
  roleBadge.textContent = isAdmin ? "管理员 / 坐席" : "普通用户";
  roleBadge.className = `badge ${isAdmin ? "badge-campus" : "badge-service"}`;

  // Role-specific wording for Tickets / Reply Inbox
  document.getElementById("ticketsNavLabel").textContent = isAdmin ? "人工坐席工单" : "我的工单与回信";
  document.getElementById("ticketsPageTitle").textContent = isAdmin ? "人工坐席与工单中心" : "我的工单与管理员回信";
  document.getElementById("ticketsPageSub").textContent = isAdmin
    ? "及时处理所有用户提交的人工问题，保存回信后将自动提醒原用户账号查收"
    : "查看您提交的人工问题处理进度与管理员回信，支持随时补充追问";

  // Role-specific search placeholder
  const sessSearch = document.getElementById("sessionSearch");
  if (sessSearch) {
    sessSearch.placeholder = isAdmin ? "搜索全部用户会话或用户名..." : "搜索我的历史会话...";
  }

  // Regular users see read-only answer mode badge; admins can toggle it
  const modeBtn = document.getElementById("answerModeToggleBtn");
  if (modeBtn) {
    modeBtn.style.cursor = isAdmin ? "pointer" : "default";
    modeBtn.title = isAdmin ? "点击切换问答范围模式" : "当前系统问答模式（管理员可切换）";
  }

  // If regular user was somehow on an admin view, switch back to chat
  if (!isAdmin && ["knowledge", "analytics", "settings"].includes(STATE.view)) {
    switchView("chat");
  }
}

async function initApp() {
  try {
    const me = await api("/api/auth/me");
    if (me.authenticated && me.user) {
      STATE.user = me.user;
      await enterAuthenticatedApp();
    } else {
      showAuthScreen();
    }
  } catch {
    showAuthScreen();
  }
}

async function enterAuthenticatedApp() {
  showAppShell();
  applyRoleUI();
  STATE.currentSessionId = null;
  STATE.messages = [];
  STATE.selectedTicketId = null;

  // Auto-select customer service mode for enterprise demo user
  if (STATE.user?.username === "customer") {
    STATE.scenario = "service";
    document.body.setAttribute("data-scenario", "service");
    document.querySelectorAll(".scen-btn").forEach((b) => b.classList.toggle("active", b.dataset.scen === "service"));
    document.getElementById("chatScenarioTag").textContent = "通用智能客服";
  } else {
    STATE.scenario = "campus";
    document.body.setAttribute("data-scenario", "campus");
    document.querySelectorAll(".scen-btn").forEach((b) => b.classList.toggle("active", b.dataset.scen === "campus"));
    document.getElementById("chatScenarioTag").textContent = "高校校园问答";
  }

  switchView("chat");
  const tasks = [refreshHealth(), loadSessions(), refreshTicketBadge()];
  if (STATE.user?.role === "admin") tasks.push(loadKbs());
  await Promise.all(tasks);
  renderWelcomeOrMessages();

  // Periodic light polling (15s) to notify user of new admin replies or admin of new tickets
  if (STATE.pollTimer) clearInterval(STATE.pollTimer);
  STATE.pollTimer = setInterval(refreshTicketBadge, 15000);
}

async function refreshHealth() {
  try {
    const h = await api("/api/health");
    document.getElementById("engineNameText").textContent = h.engine;
    STATE.answerMode = h.answer_mode || "hybrid";
    updateAnswerModeBadge();
  } catch {
    document.getElementById("engineNameText").textContent = "服务离线";
  }
}

function updateAnswerModeBadge() {
  const btn = document.getElementById("answerModeToggleBtn");
  if (!btn) return;
  if (STATE.answerMode === "strict") {
    btn.textContent = "模式：仅答知识库";
    btn.classList.remove("active");
  } else {
    btn.textContent = "模式：混合增强";
    btn.classList.add("active");
  }
}

async function toggleAnswerModeQuick() {
  if (STATE.user?.role !== "admin") {
    showToast("仅管理员账号可切换系统问答策略模式");
    return;
  }
  const next = STATE.answerMode === "hybrid" ? "strict" : "hybrid";
  try {
    await api("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer_mode: next }),
    });
    STATE.answerMode = next;
    updateAnswerModeBadge();
    showToast(
      next === "hybrid"
        ? "已切换为「混合增强模式」：库内精准溯源 + 库外通用兜底"
        : "已切换为「严格知识库模式」：仅回答知识库内明文内容",
      "success"
    );
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function refreshTicketBadge() {
  try {
    const me = await api("/api/auth/me");
    if (!me.authenticated) return;
    const badge = document.getElementById("openTicketsBadge");
    const count = me.user.role === "admin" ? me.pending_tickets : me.unread_replies;
    if (count > 0) {
      badge.textContent = me.user.role === "admin" ? count : `${count} 新回信`;
      badge.style.display = "inline-block";
    } else {
      badge.style.display = "none";
    }
  } catch {}
}

function switchScenario(scen) {
  STATE.scenario = scen;
  document.body.setAttribute("data-scenario", scen);
  document.querySelectorAll(".scen-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.scen === scen);
  });
  document.getElementById("chatScenarioTag").textContent = scen === "campus" ? "高校校园问答" : "通用智能客服";

  // Start fresh welcome if no messages yet or switching context cleanly
  STATE.currentSessionId = null;
  STATE.messages = [];
  document.getElementById("chatSessionTitle").textContent = scen === "campus" ? "校园智能问答 · 新对话" : "智能客服中心 · 新对话";
  loadSessions();
  renderWelcomeOrMessages();
  showToast(`已切换至「${scen === "campus" ? "高校校园问答" : "通用智能客服"}」场景`, "success");
}

function switchView(view) {
  STATE.view = view;
  document.querySelectorAll(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.view === view));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));

  if (view === "knowledge") {
    loadKbs().then(() => {
      loadDocuments();
      loadFaqs();
    });
  } else if (view === "tickets") {
    loadTickets();
  } else if (view === "analytics") {
    loadAnalytics();
  } else if (view === "settings") {
    loadSettings();
  }
}

// ==================== CHAT WORKSPACE ====================
async function loadSessions() {
  const q = document.getElementById("sessionSearch").value.trim();
  const data = await api(`/api/sessions?scenario=all&q=${encodeURIComponent(q)}`);
  STATE.sessions = data.sessions || [];
  renderSessionList();
}

function renderSessionList() {
  const list = document.getElementById("sessionList");
  const isAdmin = STATE.user?.role === "admin";
  if (!STATE.sessions.length) {
    list.innerHTML = `<div class="empty-hint">暂无历史会话</div>`;
    return;
  }
  list.innerHTML = STATE.sessions
    .map((s) => {
      const scenBadge =
        s.scenario === "campus"
          ? `<span class="badge badge-campus">校园</span>`
          : `<span class="badge badge-service">客服</span>`;
      const stBadge = s.status === "transferred" ? `<span class="badge badge-warn">已转工单</span>` : "";
      const ownerTag = isAdmin
        ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:3px">👤 ${escapeHtml(s.owner_name || s.user_name || "未知用户")}</div>`
        : "";
      const active = s.id === STATE.currentSessionId ? "active" : "";
      return `
        <div class="session-card ${active}" onclick="selectSession('${s.id}')">
          <div class="session-card-title">${escapeHtml(s.title)}</div>
          ${ownerTag}
          <div class="session-card-meta">
            ${scenBadge} ${stBadge}
            <span>${escapeHtml((s.updated_at || "").slice(5, 16))}</span>
          </div>
          <button class="session-del-btn" title="删除会话" onclick="event.stopPropagation(); deleteSession('${s.id}')">&times;</button>
        </div>
      `;
    })
    .join("");
}

function startNewChat() {
  STATE.currentSessionId = null;
  STATE.messages = [];
  document.getElementById("chatSessionTitle").textContent =
    STATE.scenario === "campus" ? "校园智能问答 · 新对话" : "智能客服中心 · 新对话";
  renderSessionList();
  renderWelcomeOrMessages();
  document.getElementById("chatInput").focus();
}

async function selectSession(sid) {
  try {
    const data = await api(`/api/sessions/${sid}/messages`);
    STATE.currentSessionId = sid;
    STATE.messages = data.messages || [];
    if (data.session && data.session.scenario) {
      STATE.scenario = data.session.scenario;
      document.body.setAttribute("data-scenario", STATE.scenario);
      document.querySelectorAll(".scen-btn").forEach((b) => b.classList.toggle("active", b.dataset.scen === STATE.scenario));
      document.getElementById("chatScenarioTag").textContent =
        STATE.scenario === "campus" ? "高校校园问答" : "通用智能客服";
      document.getElementById("chatSessionTitle").textContent = data.session.title;
    }
    renderSessionList();
    renderWelcomeOrMessages();
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function deleteSession(sid) {
  await api(`/api/sessions/${sid}`, { method: "DELETE" });
  if (STATE.currentSessionId === sid) {
    startNewChat();
  }
  await loadSessions();
  showToast("会话已删除");
}

function renderWelcomeOrMessages() {
  const container = document.getElementById("chatMessages");
  if (!STATE.messages.length) {
    const isCampus = STATE.scenario === "campus";
    const cards = QUICK_PROMPTS[STATE.scenario]
      .map(
        (item) => `
        <div class="quick-card" onclick="sendQuickPrompt('${escapeHtml(item.q)}')">
          <div class="quick-card-cat">${escapeHtml(item.cat)}</div>
          <div class="quick-card-q">${escapeHtml(item.q)}</div>
        </div>`
      )
      .join("");

    container.innerHTML = `
      <div class="welcome-stage">
        <div class="welcome-badge">${isCampus ? "🎓 高校校园智能问答助手" : "💼 企业级智能客服中心"}</div>
        <h1>${isCampus ? "你好，请问今天想了解什么校园事务？" : "欢迎咨询，智能客服随时为您解答"}</h1>
        <p>${
          isCampus
            ? "融合教务、学工、资助、后勤与图书馆权威制度，支持多轮追问、原文出处溯源、防幻觉拒答与一键转部门工单。"
            : "覆盖订单售后、7天退换货、数电发票、套餐版本与 API 技术排障，支持高精度 FAQ 匹配与无缝人工坐席接管。"
        }</p>
        <div class="quick-cards">${cards}</div>
      </div>
    `;
    return;
  }

  container.innerHTML = STATE.messages.map((m) => renderMessageHtml(m)).join("");
  container.scrollTop = container.scrollHeight;
}

function renderMessageHtml(m) {
  if (m.sender_type === "system") {
    return `<div class="msg-system-banner">${renderMarkdown(m.content)}</div>`;
  }
  const isUser = m.sender_type === "user";
  const isAgent = m.sender_type === "agent";
  const avatarLabel = isUser ? "我" : isAgent ? "坐席" : "AI";

  let extrasHtml = "";
  if (m.sender_type === "assistant") {
    // Citations
    const cits = m.citations || [];
    if (cits.length) {
      const chips = cits
        .map(
          (c, i) => `
          <button class="citation-chip" onclick="toggleCitationSnippet('${m.id}', ${i})">
            <span>${c.source_type === "faq" ? "📌" : "📄"} ${escapeHtml(c.title)}</span>
            <span class="citation-score">${Math.round((c.score || 0) * 100)}%</span>
          </button>`
        )
        .join("");
      const snippets = cits
        .map(
          (c, i) => `
          <div class="citation-snippet" id="cit-${m.id}-${i}">
            <strong>${escapeHtml(c.title)} · ${escapeHtml(c.section || "")}</strong>（所属：${escapeHtml(c.department || "知识库")}）<br/>
            ${escapeHtml(c.snippet || "")}
          </div>`
        )
        .join("");
      extrasHtml += `
        <div class="citations-box">
          <div class="citations-title">参考溯源（点击展开原文片段）</div>
          <div>${chips}</div>
          ${snippets}
        </div>
      `;
    }

    // Miss / General / Handoff CTA
    if (m.hit_status === "miss" || m.hit_status === "handoff" || m.hit_status === "general") {
      extrasHtml += `
        <div>
          <button class="handoff-cta" onclick="openTicketModalFromChat()">
            🙋 立即提交人工工单（自动附带对话摘要）
          </button>
        </div>
      `;
    }

    // Toolbar (Copy, Like, Dislike, Latency & Confidence)
    const likeCls = m.feedback_rating === "like" ? "active-like" : "";
    const dislikeCls = m.feedback_rating === "dislike" ? "active-dislike" : "";
    const confText = m.confidence ? `置信度 ${Math.round(m.confidence * 100)}%` : "";
    const latText = m.latency_ms ? `${m.latency_ms}ms` : "";
    extrasHtml += `
      <div class="msg-toolbar">
        <button class="tool-btn ${likeCls}" onclick="submitLike('${m.id}', this)">👍 有帮助</button>
        <button class="tool-btn ${dislikeCls}" onclick="openDislikeModal('${m.id}')">👎 未解决</button>
        <button class="tool-btn" onclick="copyText(${JSON.stringify(m.content)})">📋 复制</button>
        ${confText ? `<span>· ${confText}</span>` : ""}
        ${latText ? `<span>· ${latText}</span>` : ""}
      </div>
    `;

    // Follow-up suggestions
    const suggs = m.suggestions || [];
    if (suggs.length) {
      extrasHtml += `
        <div class="followup-row">
          ${suggs.map((q) => `<button class="followup-chip" onclick="sendQuickPrompt('${escapeHtml(q)}')">${escapeHtml(q)}</button>`).join("")}
        </div>
      `;
    }
  }

  return `
    <div class="msg-row ${m.sender_type}" id="row-${m.id}">
      <div class="msg-avatar">${avatarLabel}</div>
      <div class="msg-body">
        <div class="msg-bubble">${isUser ? escapeHtml(m.content).replace(/\n/g, "<br/>") : renderMarkdown(m.content)}</div>
        ${extrasHtml}
      </div>
    </div>
  `;
}

function toggleCitationSnippet(msgId, idx) {
  const el = document.getElementById(`cit-${msgId}-${idx}`);
  if (el) el.classList.toggle("open");
}

function copyText(text) {
  navigator.clipboard?.writeText(text).then(() => showToast("已复制到剪贴板", "success"));
}

function handleComposerKey(e) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChatMessage();
  }
}

function autoResizeTextarea(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 140) + "px";
}

function sendQuickPrompt(text) {
  document.getElementById("chatInput").value = text;
  sendChatMessage();
}

function stopStreaming() {
  if (STATE.abortController) {
    STATE.abortController.abort();
    STATE.abortController = null;
  }
}

async function sendChatMessage() {
  if (STATE.streaming) return;
  const input = document.getElementById("chatInput");
  const text = input.value.trim();
  if (!text) return;

  input.value = "";
  input.style.height = "auto";
  STATE.streaming = true;
  document.getElementById("sendBtn").disabled = true;
  document.getElementById("stopStreamBtn").style.display = "inline-flex";

  // Remove welcome screen if first message
  const container = document.getElementById("chatMessages");
  if (!STATE.messages.length) {
    container.innerHTML = "";
  }

  const tempUserMsg = { id: "tmp_u_" + Date.now(), sender_type: "user", content: text };
  const tempAiId = "tmp_a_" + Date.now();
  const tempAiMsg = { id: tempAiId, sender_type: "assistant", content: "", citations: [], suggestions: [] };
  STATE.messages.push(tempUserMsg, tempAiMsg);

  container.insertAdjacentHTML("beforeend", renderMessageHtml(tempUserMsg));
  container.insertAdjacentHTML(
    "beforeend",
    `
    <div class="msg-row assistant" id="row-${tempAiId}">
      <div class="msg-avatar">AI</div>
      <div class="msg-body">
        <div class="msg-bubble streaming-cursor" id="bubble-${tempAiId}">正在检索知识库并思考...</div>
        <div id="extras-${tempAiId}"></div>
      </div>
    </div>
  `
  );
  container.scrollTop = container.scrollHeight;

  const ctrl = new AbortController();
  STATE.abortController = ctrl;
  let fullText = "";
  let finalMeta = null;

  try {
    const resp = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: text,
        scenario: STATE.scenario,
        session_id: STATE.currentSessionId,
      }),
      signal: ctrl.signal,
    });

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";

      for (const part of parts) {
        const line = part.trim();
        if (!line.startsWith("data:")) continue;
        const payload = JSON.parse(line.slice(5).trim());

        if (payload.type === "session") {
          STATE.currentSessionId = payload.session_id;
          tempAiMsg.id = payload.assistant_message_id;
          document.getElementById("chatSessionTitle").textContent =
            document.getElementById("chatSessionTitle").textContent.includes("新对话")
              ? text.slice(0, 24)
              : document.getElementById("chatSessionTitle").textContent;
        } else if (payload.type === "delta") {
          fullText += payload.text;
          const bubble = document.getElementById(`bubble-${tempAiId}`);
          if (bubble) {
            bubble.innerHTML = renderMarkdown(fullText);
            container.scrollTop = container.scrollHeight;
          }
        } else if (payload.type === "done") {
          finalMeta = payload;
        }
      }
    }
  } catch (err) {
    if (err.name === "AbortError") {
      fullText += "\n\n*(已手动停止生成)*";
    } else {
      fullText = `请求发生异常：${err.message}`;
    }
  } finally {
    STATE.streaming = false;
    STATE.abortController = null;
    document.getElementById("sendBtn").disabled = false;
    document.getElementById("stopStreamBtn").style.display = "none";

    // Re-render final assistant row cleanly with citations, feedback & suggestions
    const finalized = {
      id: finalMeta?.message_id || tempAiMsg.id,
      sender_type: "assistant",
      content: fullText || "未收到回复",
      citations: finalMeta?.citations || [],
      suggestions: finalMeta?.suggestions || [],
      confidence: finalMeta?.confidence || 0,
      hit_status: finalMeta?.hit_status || "hit",
      latency_ms: finalMeta?.latency_ms || 0,
    };
    STATE.messages[STATE.messages.length - 1] = finalized;
    const oldRow = document.getElementById(`row-${tempAiId}`);
    if (oldRow) oldRow.outerHTML = renderMessageHtml(finalized);
    container.scrollTop = container.scrollHeight;
    loadSessions();
  }
}

async function submitLike(msgId, btn) {
  try {
    await api("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: msgId, rating: "like" }),
    });
    btn.classList.add("active-like");
    showToast("感谢您的点赞反馈！", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
}

function openDislikeModal(msgId) {
  document.getElementById("dislikeMsgId").value = msgId;
  document.getElementById("dislikeComment").value = "";
  openModal("modalDislike");
}

function pickReason(el) {
  document.querySelectorAll("#dislikeReasonChips .chip-btn").forEach((b) => b.classList.remove("active"));
  el.classList.add("active");
  STATE.selectedDislikeReason = el.textContent.trim();
}

async function confirmDislikeFeedback() {
  const msgId = document.getElementById("dislikeMsgId").value;
  const comment = document.getElementById("dislikeComment").value.trim();
  try {
    await api("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: msgId,
        rating: "dislike",
        reason_tag: STATE.selectedDislikeReason,
        comment,
      }),
    });
    closeModal("modalDislike");
    showToast("反馈已记录，并同步至运营看板知识缺口预警", "success");
    if (STATE.currentSessionId) selectSession(STATE.currentSessionId);
  } catch (e) {
    showToast(e.message, "error");
  }
}

// ==================== KNOWLEDGE BASE, DOCUMENTS & FAQ ====================
function switchKbTab(tab) {
  document.querySelectorAll(".subtab").forEach((b) => b.classList.toggle("active", b.dataset.kbtab === tab));
  document.querySelectorAll(".kb-subview").forEach((v) => v.classList.toggle("active", v.id === `kbSub-${tab}`));
}

async function loadKbs() {
  const data = await api("/api/kbs");
  STATE.kbs = data.kbs || [];
  renderKbStrip();
  populateKbSelects();
}

function renderKbStrip() {
  const strip = document.getElementById("kbStrip");
  if (!strip) return;
  const allCard = `
    <div class="kb-card ${!STATE.selectedKbId ? "active" : ""}" onclick="filterByKb(null)">
      <div class="kb-card-top">
        <span class="kb-card-name">全部知识库</span>
        <span class="badge badge-neutral">${STATE.kbs.length} 个域</span>
      </div>
      <div class="kb-card-desc">合并查看校园问答与通用智能客服所有文档与 FAQ</div>
      <div class="kb-card-stats">
        <span>文档 ${STATE.kbs.reduce((a, b) => a + (b.doc_count || 0), 0)}</span>
        <span>FAQ ${STATE.kbs.reduce((a, b) => a + (b.faq_count || 0), 0)}</span>
      </div>
    </div>
  `;
  const cards = STATE.kbs
    .map(
      (k) => `
      <div class="kb-card ${STATE.selectedKbId === k.id ? "active" : ""}" onclick="filterByKb('${k.id}')">
        <div class="kb-card-top">
          <span class="kb-card-name">${escapeHtml(k.name)}</span>
          <span class="badge ${k.scenario === "campus" ? "badge-campus" : "badge-service"}">${k.scenario === "campus" ? "校园" : "客服"}</span>
        </div>
        <div class="kb-card-desc">${escapeHtml(k.description || k.department)}</div>
        <div class="kb-card-stats">
          <span>文档 ${k.doc_count}</span>
          <span>切片 ${k.chunk_count}</span>
          <span>FAQ ${k.faq_count}</span>
        </div>
      </div>`
    )
    .join("");
  strip.innerHTML = allCard + cards;
}

function filterByKb(kbId) {
  STATE.selectedKbId = kbId;
  renderKbStrip();
  loadDocuments();
  loadFaqs();
}

function populateKbSelects() {
  const opts = STATE.kbs
    .map((k) => `<option value="${k.id}">[${k.scenario === "campus" ? "校园" : "客服"}] ${escapeHtml(k.name)} (${escapeHtml(k.department)})</option>`)
    .join("");
  ["docKbSelect", "faqKbSelect"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = opts;
  });
}

async function submitCreateKb() {
  const name = document.getElementById("newKbName").value.trim();
  const scenario = document.getElementById("newKbScenario").value;
  const department = document.getElementById("newKbDept").value.trim();
  const description = document.getElementById("newKbDesc").value.trim();
  if (!name) return showToast("请输入知识库名称", "error");
  try {
    await api("/api/kbs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, scenario, department, description }),
    });
    closeModal("modalCreateKb");
    document.getElementById("newKbName").value = "";
    document.getElementById("newKbDesc").value = "";
    await loadKbs();
    showToast("知识库创建成功", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function loadDocuments() {
  const scen = document.getElementById("docScenarioFilter").value;
  let url = `/api/documents?scenario=${scen}`;
  if (STATE.selectedKbId) url += `&kb_id=${STATE.selectedKbId}`;
  const data = await api(url);
  const tbody = document.getElementById("docTableBody");
  if (!data.documents.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-hint">暂无文档</td></tr>`;
    return;
  }
  tbody.innerHTML = data.documents
    .map((d) => {
      const stBadge =
        d.status === "active"
          ? `<span class="badge badge-success">生效中</span>`
          : d.status === "expired"
          ? `<span class="badge badge-warn">已过期降权</span>`
          : `<span class="badge badge-neutral">已禁用</span>`;
      const nextStatus = d.status === "active" ? "expired" : "active";
      return `
        <tr>
          <td><strong>${escapeHtml(d.title)}</strong></td>
          <td>
            <span class="badge ${d.scenario === "campus" ? "badge-campus" : "badge-service"}">${d.scenario === "campus" ? "校园" : "客服"}</span>
            ${escapeHtml(d.kb_name)}
          </td>
          <td><code>.${escapeHtml(d.file_type)}</code></td>
          <td>${d.chunk_count} 段</td>
          <td>${escapeHtml(d.effective_date || "-")} ~ ${escapeHtml(d.expire_date || "-")}</td>
          <td>${stBadge}</td>
          <td>
            <button class="btn btn-ghost btn-sm" onclick="inspectChunks('${d.id}')">查看切片</button>
            <button class="btn btn-ghost btn-sm" onclick="toggleDocStatus('${d.id}', '${nextStatus}')">${d.status === "active" ? "标为过期" : "恢复生效"}</button>
            <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="deleteDoc('${d.id}')">删除</button>
          </td>
        </tr>`;
    })
    .join("");
}

async function submitDocument() {
  const kb_id = document.getElementById("docKbSelect").value;
  const title = document.getElementById("docTitleInput").value.trim();
  const eff = document.getElementById("docEffDate").value;
  const exp = document.getElementById("docExpDate").value;
  const chunkSize = document.getElementById("docChunkSize").value || 380;
  const fileEl = document.getElementById("docFileInput");
  const content = document.getElementById("docContentInput").value.trim();

  try {
    if (fileEl.files && fileEl.files.length > 0) {
      const fd = new FormData();
      fd.append("kb_id", kb_id);
      fd.append("title", title);
      fd.append("effective_date", eff);
      fd.append("expire_date", exp);
      fd.append("chunk_size", chunkSize);
      fd.append("file", fileEl.files[0]);
      const res = await api("/api/documents", { method: "POST", body: fd });
      showToast(`文档解析入库成功，共生成 ${res.chunk_count} 个切片`, "success");
    } else {
      if (!title || !content) return showToast("请上传文件，或填写文档标题与正文内容", "error");
      const res = await api("/api/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kb_id, title, content, effective_date: eff, expire_date: exp, chunk_size: Number(chunkSize) }),
      });
      showToast(`文档入库成功，共生成 ${res.chunk_count} 个切片`, "success");
    }
    closeModal("modalUploadDoc");
    document.getElementById("docTitleInput").value = "";
    document.getElementById("docContentInput").value = "";
    fileEl.value = "";
    await loadKbs();
    await loadDocuments();
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function inspectChunks(docId) {
  const data = await api(`/api/documents/${docId}/chunks`);
  document.getElementById("chunksModalTitle").textContent = `切片预览 · ${data.document.title}（共 ${data.chunks.length} 段）`;
  document.getElementById("chunksModalBody").innerHTML = data.chunks
    .map(
      (c) => `
      <div class="chunk-card">
        <div class="chunk-card-meta">
          <span>#${c.chunk_index + 1} · ${escapeHtml(c.heading || "正文")}</span>
          <span>${c.char_count} 字符</span>
        </div>
        <div class="chunk-card-text">${escapeHtml(c.content)}</div>
      </div>`
    )
    .join("");
  openModal("modalChunks");
}

async function toggleDocStatus(docId, status) {
  await api(`/api/documents/${docId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  await loadDocuments();
  showToast("文档状态已更新");
}

async function deleteDoc(docId) {
  if (!confirm("确定删除该文档及其所有检索切片吗？")) return;
  await api(`/api/documents/${docId}`, { method: "DELETE" });
  await loadKbs();
  await loadDocuments();
  showToast("文档已删除");
}

// FAQ Management
async function loadFaqs() {
  const scen = document.getElementById("faqScenarioFilter").value;
  let url = `/api/faqs?scenario=${scen}`;
  if (STATE.selectedKbId) url += `&kb_id=${STATE.selectedKbId}`;
  const data = await api(url);
  const tbody = document.getElementById("faqTableBody");
  if (!data.faqs.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-hint">暂无标准 FAQ</td></tr>`;
    return;
  }
  tbody.innerHTML = data.faqs
    .map(
      (f) => `
      <tr>
        <td>
          <strong>${escapeHtml(f.question)}</strong>
          ${
            f.similar_questions.length
              ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:3px">相似问法：${escapeHtml(f.similar_questions.join(" / "))}</div>`
              : ""
          }
        </td>
        <td>
          <span class="badge ${f.scenario === "campus" ? "badge-campus" : "badge-service"}">${f.scenario === "campus" ? "校园" : "客服"}</span>
          ${escapeHtml(f.kb_name)}
        </td>
        <td><strong>${f.hit_count}</strong> 次</td>
        <td>${f.enabled ? `<span class="badge badge-success">启用</span>` : `<span class="badge badge-neutral">停用</span>`}</td>
        <td>
          <button class="btn btn-ghost btn-sm" onclick='openFaqModal(${JSON.stringify(f)})'>编辑</button>
          <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="deleteFaq('${f.id}')">删除</button>
        </td>
      </tr>`
    )
    .join("");
}

function openFaqModal(faq = null, presetQuestion = "", presetScenario = null) {
  document.getElementById("editFaqId").value = faq ? faq.id : "";
  document.getElementById("faqModalTitle").textContent = faq ? "编辑标准 FAQ" : "新增标准 FAQ";
  document.getElementById("faqQuestionInput").value = faq ? faq.question : presetQuestion;
  document.getElementById("faqSimilarInput").value = faq ? (faq.similar_questions || []).join("\n") : "";
  document.getElementById("faqAnswerInput").value = faq ? faq.answer : "";
  if (faq && faq.kb_id) {
    document.getElementById("faqKbSelect").value = faq.kb_id;
  } else if (presetScenario) {
    const matchKb = STATE.kbs.find((k) => k.scenario === presetScenario);
    if (matchKb) document.getElementById("faqKbSelect").value = matchKb.id;
  }
  openModal("modalFaq");
}

async function submitFaq() {
  const editId = document.getElementById("editFaqId").value;
  const payload = {
    kb_id: document.getElementById("faqKbSelect").value,
    question: document.getElementById("faqQuestionInput").value.trim(),
    similar_questions: document.getElementById("faqSimilarInput").value,
    answer: document.getElementById("faqAnswerInput").value.trim(),
  };
  if (!payload.question || !payload.answer) return showToast("请填写标准问题和标准答案", "error");

  try {
    if (editId) {
      await api(`/api/faqs/${editId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      showToast("FAQ 已更新", "success");
    } else {
      await api("/api/faqs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      showToast("FAQ 已入库，现已立即生效", "success");
    }
    closeModal("modalFaq");
    await loadKbs();
    await loadFaqs();
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function deleteFaq(id) {
  if (!confirm("确认删除该条 FAQ 吗？")) return;
  await api(`/api/faqs/${id}`, { method: "DELETE" });
  await loadKbs();
  await loadFaqs();
  showToast("FAQ 已删除");
}

// Retrieval Playground
async function runRecallTest() {
  const query = document.getElementById("recallQueryInput").value.trim();
  const scenario = document.getElementById("recallScenarioSelect").value;
  if (!query) return showToast("请输入测试问题", "error");

  const data = await api("/api/rag/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, scenario, top_k: 5 }),
  });

  const box = document.getElementById("recallResults");
  if (!data.results.length) {
    box.innerHTML = `<div class="empty-hint">未召回任何匹配切片（当前拒答阈值：${data.threshold}）</div>`;
    return;
  }

  box.innerHTML = data.results
    .map((r, i) => {
      const pass = r.score >= data.threshold;
      const pct = Math.min(100, Math.round(r.score * 100));
      return `
        <div class="recall-item">
          <div class="recall-item-head">
            <div>
              <strong>#${i + 1} ${escapeHtml(r.title)}</strong>
              <span class="badge ${r.source_type === "faq" ? "badge-campus" : "badge-neutral"}" style="margin-left:6px">${r.source_type === "faq" ? "FAQ 优先" : "文档切片"}</span>
              <span class="badge ${pass ? "badge-success" : "badge-warn"}" style="margin-left:4px">${pass ? "通过阈值" : "低于阈值"}</span>
            </div>
            <div>
              <div class="score-bar-wrap"><div class="score-bar-fill" style="width:${pct}%;background:${pass ? "var(--success)" : "var(--warn)"}"></div></div>
              <strong>${r.score}</strong> <span style="font-size:11px;color:var(--text-muted)">(阈值 ${data.threshold})</span>
            </div>
          </div>
          <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.6">${escapeHtml(r.content)}</div>
        </div>
      `;
    })
    .join("");
}

// ==================== TICKETS & AGENT DESK ====================
function updateTicketDeptOptions() {
  const scen = document.getElementById("ticketScenario").value;
  const depts = DEPT_OPTIONS[scen] || DEPT_OPTIONS.campus;
  document.getElementById("ticketDept").innerHTML = depts.map((d) => `<option value="${d}">${d}</option>`).join("");
}

function openTicketModalFromChat() {
  document.getElementById("ticketSessionId").value = STATE.currentSessionId || "";
  document.getElementById("ticketScenario").value = STATE.scenario;
  updateTicketDeptOptions();
  document.getElementById("ticketUserName").value = STATE.user?.display_name || "";
  document.getElementById("ticketContact").value = STATE.user?.contact || "";

  const lastUser = [...STATE.messages].reverse().find((m) => m.sender_type === "user");
  document.getElementById("ticketSubject").value = lastUser ? lastUser.content.slice(0, 40) : "";
  const summaryLines = STATE.messages
    .filter((m) => m.sender_type === "user" || m.sender_type === "assistant")
    .slice(-4)
    .map((m) => `${m.sender_type === "user" ? "用户" : "AI"}：${m.content.slice(0, 100)}`)
    .join("\n");
  document.getElementById("ticketSummary").value = summaryLines
    ? `【AI自动提取对话摘要】\n${summaryLines}`
    : "";
  openModal("modalTicket");
}

function openTicketModalManual() {
  document.getElementById("ticketSessionId").value = "";
  document.getElementById("ticketScenario").value = STATE.scenario;
  updateTicketDeptOptions();
  document.getElementById("ticketUserName").value = STATE.user?.display_name || "";
  document.getElementById("ticketContact").value = STATE.user?.contact || "";
  document.getElementById("ticketSubject").value = "";
  document.getElementById("ticketSummary").value = "";
  openModal("modalTicket");
}

async function submitTicket() {
  const payload = {
    session_id: document.getElementById("ticketSessionId").value || null,
    scenario: document.getElementById("ticketScenario").value,
    target_dept: document.getElementById("ticketDept").value,
    user_name: document.getElementById("ticketUserName").value.trim() || "匿名用户",
    contact: document.getElementById("ticketContact").value.trim(),
    subject: document.getElementById("ticketSubject").value.trim(),
    summary: document.getElementById("ticketSummary").value.trim(),
  };
  if (!payload.subject) return showToast("请填写工单主题", "error");

  try {
    const res = await api("/api/tickets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    closeModal("modalTicket");
    showToast(`工单 ${res.ticket.ticket_no} 已创建并派发至 ${payload.target_dept}`, "success");
    await refreshTicketBadge();
    if (STATE.view === "tickets") await loadTickets();
    if (STATE.currentSessionId && STATE.currentSessionId === payload.session_id) {
      await selectSession(STATE.currentSessionId);
    }
  } catch (e) {
    showToast(e.message, "error");
  }
}

function setTicketFilter(status, btn) {
  STATE.ticketFilter = status;
  document.querySelectorAll(".pill-filter").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  loadTickets();
}

async function loadTickets() {
  const data = await api(`/api/tickets?status=${STATE.ticketFilter}`);
  const queue = document.getElementById("ticketQueue");
  const tickets = data.tickets || [];
  const isAdmin = STATE.user?.role === "admin";
  if (!tickets.length) {
    queue.innerHTML = `<div class="empty-hint">${isAdmin ? "当前筛选下暂无工单" : "您暂未提交过人工工单，点击右上角即可提交"}</div>`;
    document.getElementById("ticketDetailPane").innerHTML = `<div class="empty-hint">暂无选中的工单</div>`;
    return;
  }

  queue.innerHTML = tickets
    .map((t) => {
      const stMap = {
        open: `<span class="badge badge-danger">待处理</span>`,
        in_progress: `<span class="badge badge-warn">已回信·待确认</span>`,
        resolved: `<span class="badge badge-success">已完成</span>`,
      };
      const unreadTag = !isAdmin && t.user_unread ? `<span class="unread-dot-badge">新回信</span>` : "";
      const hasReplyTag = !isAdmin && !t.user_unread && t.agent_reply ? `<span class="badge badge-success">已回信</span>` : "";
      return `
        <div class="ticket-item ${STATE.selectedTicketId === t.id ? "active" : ""}" onclick="selectTicket('${t.id}')">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px">
            <code style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(t.ticket_no)}</code>
            <div style="display:flex;gap:4px;align-items:center">${unreadTag}${hasReplyTag}${stMap[t.status] || ""}</div>
          </div>
          <div style="font-weight:700;font-size:13.5px;margin-bottom:6px">${escapeHtml(t.subject)}</div>
          <div style="display:flex;gap:6px;align-items:center;font-size:11.5px;color:var(--text-secondary)">
            <span class="badge ${t.scenario === "campus" ? "badge-campus" : "badge-service"}">${escapeHtml(t.target_dept)}</span>
            <span>${escapeHtml(t.user_name)}</span>
          </div>
        </div>
      `;
    })
    .join("");

  const stillExists = tickets.some((t) => t.id === STATE.selectedTicketId);
  if ((!STATE.selectedTicketId || !stillExists) && tickets.length) {
    selectTicket(tickets[0].id);
  }
}

async function selectTicket(tid) {
  STATE.selectedTicketId = tid;
  const isAdmin = STATE.user?.role === "admin";
  const data = await api(`/api/tickets/${tid}`);
  const t = data.ticket;
  const ctx = data.context_messages || [];
  const quickReplies = AGENT_QUICK_REPLIES[t.scenario] || AGENT_QUICK_REPLIES.campus;
  const stLabel = { open: "待处理", in_progress: "处理中（待用户确认）", resolved: "用户已确认完成" }[t.status] || t.status;
  const stCls = { open: "badge-danger", in_progress: "badge-warn", resolved: "badge-success" }[t.status] || "badge-neutral";

  // Refresh unread badge after user opens a ticket
  if (!isAdmin) refreshTicketBadge();

  const pane = document.getElementById("ticketDetailPane");
  const contextSection = ctx.length
    ? `
      <div>
        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px">关联的智能问答对话记录（共 ${ctx.length} 条）</div>
        <div class="context-box">
          ${ctx
            .map(
              (m) => `
            <div class="ctx-line">
              <span class="ctx-role" style="color:${m.sender_type === "user" ? "var(--accent)" : m.sender_type === "agent" ? "#b45309" : "var(--text-secondary)"}">${m.sender_type === "user" ? "用户" : m.sender_type === "agent" ? "管理员" : "AI"}:</span>
              <span>${escapeHtml(m.content)}</span>
            </div>`
            )
            .join("")}
        </div>
      </div>`
    : "";

  const followupHistorySection = t.user_followup
    ? `
      <div>
        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px">用户补充留言 / 追问记录</div>
        <div class="followup-history-box">${escapeHtml(t.user_followup)}</div>
      </div>`
    : "";

  if (isAdmin) {
    pane.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:1px solid var(--border-subtle);padding-bottom:14px">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
            <code style="font-size:12px;color:var(--text-muted)">${escapeHtml(t.ticket_no)}</code>
            <span class="badge ${t.scenario === "campus" ? "badge-campus" : "badge-service"}">${t.scenario === "campus" ? "校园问答" : "智能客服"}</span>
            <span class="badge badge-neutral">${escapeHtml(t.target_dept)}</span>
          </div>
          <h2 style="font-size:18px;font-weight:700">${escapeHtml(t.subject)}</h2>
          <div style="font-size:12.5px;color:var(--text-secondary);margin-top:4px">
            提交用户：${escapeHtml(t.user_name)} ${t.contact ? `· 联系方式：${escapeHtml(t.contact)}` : ""} · 创建时间：${escapeHtml(t.created_at)}
          </div>
        </div>
        ${
          t.status === "resolved"
            ? `<span class="badge badge-success" style="font-size:12.5px;padding:4px 12px">✓ 用户已确认完成</span>`
            : `<select id="agentTicketStatus" class="select-sm" style="width:146px" onchange="saveTicketUpdate('${t.id}')">
                <option value="open" ${t.status === "open" ? "selected" : ""}>待处理</option>
                <option value="in_progress" ${t.status === "in_progress" ? "selected" : ""}>处理中（待用户确认）</option>
              </select>`
        }
      </div>

      <div>
        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px">用户提交的问题描述 / AI 摘要</div>
        <div style="background:var(--surface-alt);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:13px;white-space:pre-wrap;line-height:1.6">${escapeHtml(t.summary)}</div>
      </div>

      ${followupHistorySection}
      ${contextSection}

      <div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <span style="font-size:12.5px;font-weight:700;color:var(--text-secondary)">管理员正式回信（保存后将通知原用户账号并同步至其对话窗口）</span>
          <div style="display:flex;gap:6px">
            ${quickReplies.map((qr, i) => `<button class="chip-btn" type="button" onclick="fillQuickReply(${JSON.stringify(qr)})">快捷短语 ${i + 1}</button>`).join("")}
          </div>
        </div>
        <textarea id="agentReplyInput" class="textarea" rows="4" placeholder="输入给用户的正式解答与处理结论...">${escapeHtml(t.agent_reply || "")}</textarea>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div>
          ${
            t.promoted_to_faq
              ? `<span class="badge badge-success">✓ 已沉淀至 FAQ 知识库</span>`
              : `<button class="btn btn-outline" onclick="promoteTicketToFaq('${t.id}')">✨ 一键沉淀为标准 FAQ</button>`
          }
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span style="font-size:12px;color:var(--text-muted)">工单仅由提交问题的用户本人确认「已完成」</span>
          ${
            t.status === "resolved"
              ? `<button class="btn btn-outline" onclick="saveTicketUpdate('${t.id}', 'resolved')">更新补充说明</button>`
              : `<button class="btn btn-primary" onclick="saveTicketUpdate('${t.id}', 'in_progress')">发送回信并通知用户确认</button>`
          }
        </div>
      </div>
    `;
  } else {
    // Regular User Reply Inbox View
    const replyBlock = t.agent_reply
      ? `
        <div>
          <div style="font-size:12.5px;font-weight:700;color:#065f46;margin-bottom:6px">📬 管理员正式回信（${escapeHtml(t.target_dept)} · 更新于 ${escapeHtml(t.updated_at)}）</div>
          <div class="reply-highlight-box">${escapeHtml(t.agent_reply)}</div>
        </div>`
      : `
        <div class="reply-pending-box">
          ⏳ <strong>已成功派发至「${escapeHtml(t.target_dept)}」</strong>：管理员正在审核处理您的问题，回复后您将在此处及左侧栏看到红色「新回信」提示。
        </div>`;

    pane.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:1px solid var(--border-subtle);padding-bottom:14px">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
            <code style="font-size:12px;color:var(--text-muted)">${escapeHtml(t.ticket_no)}</code>
            <span class="badge ${t.scenario === "campus" ? "badge-campus" : "badge-service"}">${t.scenario === "campus" ? "校园问答" : "智能客服"}</span>
            <span class="badge badge-neutral">${escapeHtml(t.target_dept)}</span>
          </div>
          <h2 style="font-size:18px;font-weight:700">${escapeHtml(t.subject)}</h2>
          <div style="font-size:12.5px;color:var(--text-secondary);margin-top:4px">
            提交时间：${escapeHtml(t.created_at)} · 最近更新：${escapeHtml(t.updated_at)}
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
          <span class="badge ${stCls}" style="font-size:12.5px;padding:4px 12px">${stLabel}</span>
          ${
            t.status !== "resolved"
              ? `<button class="btn btn-primary btn-sm" onclick="resolveMyTicket('${t.id}')">✓ 确认已完成</button>`
              : ""
          }
        </div>
      </div>

      ${replyBlock}

      <div>
        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px">我提交的问题描述</div>
        <div style="background:var(--surface-alt);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:13px;white-space:pre-wrap;line-height:1.6">${escapeHtml(t.summary)}</div>
      </div>

      ${followupHistorySection}
      ${contextSection}

      <div style="border-top:1px solid var(--border-subtle);padding-top:14px">
        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px">还有疑问？向管理员补充留言 / 追问</div>
        <div style="display:flex;gap:8px">
          <input type="text" id="userFollowupInput" class="input" placeholder="输入补充说明或追问内容，提交后将重新通知管理员..." onkeydown="if(event.key==='Enter') submitTicketFollowup('${t.id}')" />
          <button class="btn btn-primary" style="flex-shrink:0" onclick="submitTicketFollowup('${t.id}')">发送补充留言</button>
        </div>
      </div>
    `;
  }

  loadTicketsHighlight(tid);
}

async function submitTicketFollowup(tid) {
  const input = document.getElementById("userFollowupInput");
  const content = (input?.value || "").trim();
  if (!content) return showToast("请输入补充留言内容", "error");
  try {
    await api(`/api/tickets/${tid}/followup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    showToast("补充留言已发送给管理员", "success");
    await loadTickets();
    await selectTicket(tid);
  } catch (e) {
    showToast(e.message, "error");
  }
}

function loadTicketsHighlight(tid) {
  document.querySelectorAll(".ticket-item").forEach((el) => {
    el.classList.toggle("active", el.getAttribute("onclick")?.includes(tid));
  });
}

function fillQuickReply(text) {
  document.getElementById("agentReplyInput").value = text;
}

async function resolveMyTicket(tid) {
  try {
    await api(`/api/tickets/${tid}/resolve`, { method: "POST" });
    showToast("已确认问题解决，工单已标记为已完成！", "success");
    await refreshTicketBadge();
    await loadTickets();
    await selectTicket(tid);
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function saveTicketUpdate(tid, explicitStatus = null) {
  const selectEl = document.getElementById("agentTicketStatus");
  const status = explicitStatus || (selectEl ? selectEl.value : "in_progress");
  const agent_reply = document.getElementById("agentReplyInput").value.trim();
  try {
    await api(`/api/tickets/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, agent_reply }),
    });
    showToast(
      status === "resolved" ? "回信已发送，工单已标记为已完成！" : "回信与处理状态已保存并通知用户",
      "success"
    );
    await refreshTicketBadge();
    await loadTickets();
    await selectTicket(tid);
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function promoteTicketToFaq(tid) {
  try {
    await api(`/api/tickets/${tid}/promote-faq`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    showToast("已成功沉淀为 FAQ，智能问答将立即可检索命中！", "success");
    await loadKbs();
    await selectTicket(tid);
  } catch (e) {
    showToast(e.message, "error");
  }
}

// ==================== ANALYTICS DASHBOARD ====================
async function loadAnalytics() {
  const data = await api("/api/analytics");
  const k = data.kpis;

  document.getElementById("kpiGrid").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">累计用户提问</div>
      <div class="kpi-val">${k.total_queries}</div>
      <div class="kpi-sub">知识文档 ${k.doc_total} · FAQ ${k.faq_total}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">知识库独立命中率</div>
      <div class="kpi-val" style="color:var(--success)">${k.hit_rate}%</div>
      <div class="kpi-sub">未命中拒答 ${k.miss_count} 次</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">用户评价满意率</div>
      <div class="kpi-val" style="color:var(--accent)">${k.satisfaction_rate}%</div>
      <div class="kpi-sub">👍 ${k.likes} · 👎 ${k.dislikes}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">平均响应耗时</div>
      <div class="kpi-val">${k.avg_latency_ms}<span style="font-size:14px;font-weight:600">ms</span></div>
      <div class="kpi-sub">流式首字秒级输出</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">人工工单（待处理）</div>
      <div class="kpi-val" style="color:${k.ticket_open > 0 ? "var(--warn)" : "var(--text)"}">${k.ticket_open}<span style="font-size:14px;color:var(--text-muted)"> / ${k.ticket_total}</span></div>
      <div class="kpi-sub">含自动路由与沉淀闭环</div>
    </div>
  `;

  // Pure SVG 7-Day Trend Bar Chart
  const trend = data.trend || [];
  const maxV = Math.max(...trend.map((t) => t.total), 4);
  const svgW = 460;
  const svgH = 180;
  const barW = 30;
  const gap = (svgW - 40) / trend.length;
  const bars = trend
    .map((t, i) => {
      const x = 26 + i * gap;
      const hTotal = Math.round((t.total / maxV) * 120);
      const hHit = Math.round((t.hits / maxV) * 120);
      return `
        <rect x="${x}" y="${145 - hTotal}" width="${barW}" height="${hTotal}" rx="5" fill="#e2e8f0" />
        <rect x="${x}" y="${145 - hHit}" width="${barW}" height="${hHit}" rx="5" fill="var(--accent)" />
        <text x="${x + barW / 2}" y="${138 - hTotal}" text-anchor="middle" font-size="11" fill="#475569" font-weight="600">${t.total}</text>
        <text x="${x + barW / 2}" y="166" text-anchor="middle" font-size="11" fill="#64748b">${t.date}</text>
      `;
    })
    .join("");
  document.getElementById("trendChartContainer").innerHTML = `
    <svg viewBox="0 0 ${svgW} ${svgH}" width="100%" height="185">
      <line x1="16" y1="145" x2="${svgW - 10}" y2="145" stroke="#e2e8f0" stroke-width="1"/>
      ${bars}
    </svg>
    <div style="display:flex;gap:16px;justify-content:center;font-size:11.5px;color:var(--text-secondary)">
      <span><span style="display:inline-block;width:10px;height:10px;background:#e2e8f0;border-radius:2px;margin-right:4px"></span>总咨询量</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:var(--accent);border-radius:2px;margin-right:4px"></span>知识库命中解决</span>
    </div>
  `;

  // Scenario & Dept distribution
  const sc = data.scenario_split;
  const totalSc = Math.max(sc.campus + sc.service, 1);
  const deptMax = Math.max(...(data.dept_tickets || []).map((d) => d.cnt), 1);
  document.getElementById("distChartContainer").innerHTML = `
    <div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin-bottom:10px">双场景咨询分布</div>
    <div class="bar-row">
      <div class="bar-label">🎓 高校校园问答</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round((sc.campus / totalSc) * 100)}%;background:var(--campus)"></div></div>
      <div class="bar-val">${sc.campus}</div>
    </div>
    <div class="bar-row">
      <div class="bar-label">💼 通用智能客服</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round((sc.service / totalSc) * 100)}%;background:var(--service)"></div></div>
      <div class="bar-val">${sc.service}</div>
    </div>
    <div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin:14px 0 10px">各部门工单流转统计</div>
    ${(data.dept_tickets || [])
      .map(
        (d) => `
      <div class="bar-row">
        <div class="bar-label">${escapeHtml(d.target_dept)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round((d.cnt / deptMax) * 100)}%;background:var(--warn)"></div></div>
        <div class="bar-val">${d.cnt} 单</div>
      </div>`
      )
      .join("")}
  `;

  // Hot FAQs
  document.getElementById("hotFaqList").innerHTML = (data.hot_faqs || [])
    .map(
      (f, i) => `
      <div class="rank-item">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <span class="badge ${i < 3 ? "badge-campus" : "badge-neutral"}">#${i + 1}</span>
          <span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(f.question)}</span>
        </div>
        <span style="font-size:12px;color:var(--text-secondary);white-space:nowrap">${f.hit_count} 次命中</span>
      </div>`
    )
    .join("");

  // Knowledge Gaps
  const gaps = data.knowledge_gaps || [];
  document.getElementById("knowledgeGapList").innerHTML = gaps.length
    ? gaps
        .map(
          (g) => `
        <div class="gap-item">
          <div style="min-width:0">
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px">
              <span class="badge ${g.type === "未命中拒答" ? "badge-warn" : "badge-danger"}">${escapeHtml(g.type)}</span>
              <span class="badge ${g.scenario === "campus" ? "badge-campus" : "badge-service"}">${g.scenario === "campus" ? "校园" : "客服"}</span>
            </div>
            <div style="font-weight:600;font-size:13px">${escapeHtml(g.question)}</div>
            <div style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(g.detail)}</div>
          </div>
          <button class="btn btn-outline btn-sm" onclick="quickAddFaqFromGap(${JSON.stringify(g.question)}, '${g.scenario}')">补录 FAQ</button>
        </div>`
        )
        .join("")
    : `<div class="empty-hint">暂无知识缺口预警</div>`;

  // Audit Logs
  document.getElementById("auditLogBody").innerHTML = (data.audit_logs || [])
    .map((l) => {
      const hitMap = {
        hit: `<span class="badge badge-success">知识库命中</span>`,
        general: `<span class="badge badge-campus">通用兜底</span>`,
        miss: `<span class="badge badge-warn">未命中拒答</span>`,
        blocked: `<span class="badge badge-danger">安全拦截</span>`,
        handoff: `<span class="badge badge-neutral">转人工</span>`,
        chat: `<span class="badge badge-neutral">寒暄</span>`,
      };
      const fb = l.feedback_rating === "like" ? "👍" : l.feedback_rating === "dislike" ? "👎" : "-";
      return `
        <tr>
          <td style="color:var(--text-muted);font-size:12px">${escapeHtml((l.created_at || "").slice(5, 16))}</td>
          <td><span class="badge ${l.scenario === "campus" ? "badge-campus" : "badge-service"}">${l.scenario === "campus" ? "校园" : "客服"}</span></td>
          <td style="max-width:280px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(l.question || "-")}</td>
          <td>${hitMap[l.hit_status] || l.hit_status}</td>
          <td>${l.confidence ? Math.round(l.confidence * 100) + "%" : "-"}</td>
          <td>${l.latency_ms}ms</td>
          <td>${fb}</td>
        </tr>`;
    })
    .join("");
}

function quickAddFaqFromGap(question, scenario) {
  switchView("knowledge");
  switchKbTab("faqs");
  setTimeout(() => openFaqModal(null, question, scenario), 120);
}

// ==================== SYSTEM SETTINGS ====================
async function loadSettings() {
  const data = await api("/api/settings");
  const s = data.settings || {};
  document.getElementById("cfgAnswerMode").value = s.answer_mode || "hybrid";
  document.getElementById("cfgLlmEnabled").checked = s.llm_enabled === "true";
  document.getElementById("cfgLlmBaseUrl").value = s.llm_base_url || "";
  document.getElementById("cfgLlmApiKey").value = s.llm_api_key || "";
  document.getElementById("cfgLlmModel").value = s.llm_model || "";
  document.getElementById("cfgTopK").value = s.top_k || 4;
  document.getElementById("cfgThreshold").value = s.score_threshold || 0.24;
  document.getElementById("cfgHistoryTurns").value = s.history_turns || 5;
  document.getElementById("cfgCampusPrompt").value = s.campus_prompt || "";
  document.getElementById("cfgServicePrompt").value = s.service_prompt || "";
  document.getElementById("cfgRefusalMessage").value = s.refusal_message || "";
  document.getElementById("cfgBlockedKeywords").value = s.blocked_keywords || "";
}

function fillLlmPreset(provider) {
  const presets = {
    zhipu: { url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash" },
    siliconflow: { url: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-7B-Instruct" },
    deepseek: { url: "https://api.deepseek.com/v1", model: "deepseek-chat" },
    qwen: { url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
    gemini: { url: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-2.0-flash" },
    openai: { url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    ollama: { url: "http://127.0.0.1:11434/v1", model: "qwen2.5:3b" },
  };
  const p = presets[provider];
  if (p) {
    document.getElementById("cfgLlmBaseUrl").value = p.url;
    document.getElementById("cfgLlmModel").value = p.model;
    showToast(`已填充 ${provider} 接口参数模板`);
  }
}

async function saveSettings() {
  const payload = {
    answer_mode: document.getElementById("cfgAnswerMode").value,
    llm_enabled: document.getElementById("cfgLlmEnabled").checked ? "true" : "false",
    llm_base_url: document.getElementById("cfgLlmBaseUrl").value.trim(),
    llm_api_key: document.getElementById("cfgLlmApiKey").value.trim(),
    llm_model: document.getElementById("cfgLlmModel").value.trim(),
    top_k: document.getElementById("cfgTopK").value,
    score_threshold: document.getElementById("cfgThreshold").value,
    history_turns: document.getElementById("cfgHistoryTurns").value,
    campus_prompt: document.getElementById("cfgCampusPrompt").value.trim(),
    service_prompt: document.getElementById("cfgServicePrompt").value.trim(),
    refusal_message: document.getElementById("cfgRefusalMessage").value.trim(),
    blocked_keywords: document.getElementById("cfgBlockedKeywords").value.trim(),
  };
  try {
    await api("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    await refreshHealth();
    showToast("系统配置已保存并立即生效", "success");
  } catch (e) {
    showToast(e.message, "error");
  }
}

async function testLlmConnection() {
  const resSpan = document.getElementById("llmTestResult");
  resSpan.textContent = "正在测试接口连通性...";
  try {
    const res = await api("/api/settings/test-llm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        llm_base_url: document.getElementById("cfgLlmBaseUrl").value.trim(),
        llm_api_key: document.getElementById("cfgLlmApiKey").value.trim(),
        llm_model: document.getElementById("cfgLlmModel").value.trim(),
      }),
    });
    resSpan.style.color = "var(--success)";
    resSpan.textContent = `✓ 连接成功：${res.reply}`;
  } catch (e) {
    resSpan.style.color = "var(--danger)";
    resSpan.textContent = `✗ 失败：${e.message}`;
  }
}

// Start Application
window.addEventListener("DOMContentLoaded", initApp);
