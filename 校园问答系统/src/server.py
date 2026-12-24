"""
SmartQA Hub - Dual-Scenario Smart Customer Service & Campus Q&A System
Flask Backend Server (REST API + SSE Streaming + Static Web UI)
"""

import functools
import json
import os
import uuid
from datetime import datetime, timedelta

from flask import Flask, Response, jsonify, request, send_from_directory, session as flask_session, stream_with_context
from werkzeug.security import check_password_hash, generate_password_hash

from src.database import chunk_text, get_db, init_db, now_iso
from src.doc_parser import parse_uploaded_file
from src.rag_engine import (
    get_settings_dict,
    is_llm_configured,
    is_local_llm_url,
    mask_pii,
    retrieve_knowledge,
    stream_rag_response,
)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND_DIR = os.path.join(BASE_DIR, "public")

app = Flask(__name__, static_folder=FRONTEND_DIR, static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024 * 1024  # 16MB upload limit

# Initialize SQLite schema and seed data on startup
init_db()
app.secret_key = get_settings_dict().get("flask_secret_key", "smartqa-hub-local-secret-key")
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"


# ---------------------------------------------------------------------------
# Auth & RBAC Helpers
# ---------------------------------------------------------------------------
def get_current_user():
    uid = flask_session.get("user_id")
    if not uid:
        return None
    conn = get_db()
    row = conn.execute(
        "SELECT id, username, display_name, role, department, contact, created_at FROM users WHERE id = ?",
        (uid,),
    ).fetchone()
    conn.close()
    return dict(row) if row else None


def login_required(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        user = get_current_user()
        if not user:
            return jsonify({"error": "请先登录账号", "code": "UNAUTHORIZED"}), 401
        return fn(*args, **kwargs)
    return wrapper


def admin_required(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        user = get_current_user()
        if not user:
            return jsonify({"error": "请先登录账号", "code": "UNAUTHORIZED"}), 401
        if user["role"] != "admin":
            return jsonify({"error": "该操作仅限管理员账号访问", "code": "FORBIDDEN"}), 403
        return fn(*args, **kwargs)
    return wrapper


# ---------------------------------------------------------------------------
# Authentication Endpoints
# ---------------------------------------------------------------------------
@app.route("/api/auth/me", methods=["GET"])
def auth_me():
    user = get_current_user()
    if not user:
        return jsonify({"authenticated": False, "user": None})
    conn = get_db()
    if user["role"] == "admin":
        pending_tickets = conn.execute("SELECT COUNT(*) FROM tickets WHERE status = 'open'").fetchone()[0]
        unread_replies = 0
    else:
        pending_tickets = conn.execute(
            "SELECT COUNT(*) FROM tickets WHERE user_id = ? AND status != 'resolved'", (user["id"],)
        ).fetchone()[0]
        unread_replies = conn.execute(
            "SELECT COUNT(*) FROM tickets WHERE user_id = ? AND user_unread = 1", (user["id"],)
        ).fetchone()[0]
    conn.close()
    return jsonify(
        {
            "authenticated": True,
            "user": user,
            "unread_replies": unread_replies,
            "pending_tickets": pending_tickets,
        }
    )


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    if not username or not password:
        return jsonify({"error": "请输入账号和密码"}), 400

    conn = get_db()
    row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
    conn.close()
    if not row or not check_password_hash(row["password_hash"], password):
        return jsonify({"error": "账号或密码错误"}), 401

    flask_session["user_id"] = row["id"]
    user_info = {
        "id": row["id"],
        "username": row["username"],
        "display_name": row["display_name"],
        "role": row["role"],
        "department": row["department"],
        "contact": row["contact"],
    }
    return jsonify({"ok": True, "user": user_info})


@app.route("/api/auth/register", methods=["POST"])
def auth_register():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip() or username
    department = (data.get("department") or "普通用户").strip()
    contact = (data.get("contact") or "").strip()

    if len(username) < 3 or len(username) > 24:
        return jsonify({"error": "用户名长度需在 3~24 个字符之间"}), 400
    if len(password) < 6:
        return jsonify({"error": "密码长度不能少于 6 位"}), 400

    conn = get_db()
    exists = conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone()
    if exists:
        conn.close()
        return jsonify({"error": "该用户名已被注册，请换一个"}), 409

    uid = f"user_{uuid.uuid4().hex[:8]}"
    conn.execute(
        """
        INSERT INTO users(id, username, password_hash, display_name, role, department, contact, created_at)
        VALUES (?, ?, ?, ?, 'user', ?, ?, ?)
        """,
        (uid, username, generate_password_hash(password), display_name, department, contact, now_iso()),
    )
    conn.commit()
    conn.close()

    flask_session["user_id"] = uid
    return jsonify(
        {
            "ok": True,
            "user": {
                "id": uid,
                "username": username,
                "display_name": display_name,
                "role": "user",
                "department": department,
                "contact": contact,
            },
        }
    ), 201


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    flask_session.clear()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# Static Frontend Entry
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.route("/api/health")
def health():
    settings = get_settings_dict()
    llm_active = is_llm_configured(settings)
    return jsonify(
        {
            "status": "ok",
            "engine": f"LLM ({settings.get('llm_model', 'custom')})" if llm_active else "内置本地混合 RAG 引擎",
            "llm_enabled": llm_active,
            "answer_mode": settings.get("answer_mode", "hybrid"),
            "timestamp": now_iso(),
        }
    )


# ---------------------------------------------------------------------------
# Sessions & Streaming Chat
# ---------------------------------------------------------------------------
@app.route("/api/sessions", methods=["GET"])
@login_required
def list_sessions():
    user = get_current_user()
    scenario = request.args.get("scenario", "all")
    q = request.args.get("q", "").strip()
    conn = get_db()
    sql = """
        SELECT s.*, COALESCE(u.display_name, s.user_name) AS owner_name, COALESCE(u.username, '') AS owner_username
        FROM sessions s
        LEFT JOIN users u ON s.user_id = u.id
        WHERE 1=1
    """
    params = []
    if user["role"] != "admin":
        sql += " AND s.user_id = ?"
        params.append(user["id"])
    if scenario in ("campus", "service"):
        sql += " AND s.scenario = ?"
        params.append(scenario)
    if q:
        if user["role"] == "admin":
            sql += " AND (s.title LIKE ? OR s.user_name LIKE ? OR u.display_name LIKE ? OR u.username LIKE ?)"
            params.extend([f"%{q}%", f"%{q}%", f"%{q}%", f"%{q}%"])
        else:
            sql += " AND s.title LIKE ?"
            params.append(f"%{q}%")
    sql += " ORDER BY s.updated_at DESC LIMIT 100"
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    conn.close()
    return jsonify({"sessions": rows})


@app.route("/api/sessions", methods=["POST"])
@login_required
def create_session():
    user = get_current_user()
    data = request.get_json(silent=True) or {}
    scenario = data.get("scenario", "campus")
    if scenario not in ("campus", "service"):
        scenario = "campus"
    title = (data.get("title") or ("新校园问答会话" if scenario == "campus" else "新智能客服会话")).strip()[:40]
    user_name = user["display_name"]
    sid = f"sess_{uuid.uuid4().hex[:10]}"
    ts = now_iso()

    conn = get_db()
    conn.execute(
        "INSERT INTO sessions(id, title, scenario, user_id, user_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
        (sid, title, scenario, user["id"], user_name, ts, ts),
    )
    conn.commit()
    row = dict(conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone())
    conn.close()
    return jsonify({"session": row}), 201


@app.route("/api/sessions/<session_id>", methods=["DELETE"])
@login_required
def delete_session(session_id: str):
    user = get_current_user()
    conn = get_db()
    sess = conn.execute("SELECT user_id FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if sess and sess["user_id"] != user["id"] and user["role"] != "admin":
        conn.close()
        return jsonify({"error": "无权删除他人会话"}), 403
    conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/sessions/<session_id>/messages", methods=["GET"])
@login_required
def get_session_messages(session_id: str):
    user = get_current_user()
    conn = get_db()
    sess = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if not sess:
        conn.close()
        return jsonify({"error": "会话不存在"}), 404
    if sess["user_id"] and sess["user_id"] != user["id"] and user["role"] != "admin":
        conn.close()
        return jsonify({"error": "无权查看他人会话"}), 403

    rows = conn.execute(
        """
        SELECT m.*, f.rating AS feedback_rating, f.reason_tag AS feedback_reason
        FROM messages m
        LEFT JOIN feedbacks f ON f.message_id = m.id
        WHERE m.session_id = ?
        ORDER BY m.created_at ASC, m.rowid ASC
        """,
        (session_id,),
    ).fetchall()
    conn.close()

    msgs = []
    for r in rows:
        item = dict(r)
        item["citations"] = json.loads(item["citations"] or "[]")
        item["suggestions"] = json.loads(item["suggestions"] or "[]")
        msgs.append(item)
    return jsonify({"session": dict(sess), "messages": msgs})


@app.route("/api/chat/stream", methods=["POST"])
@login_required
def chat_stream():
    user = get_current_user()
    data = request.get_json(silent=True) or {}
    query = (data.get("message") or "").strip()
    scenario = data.get("scenario", "campus")
    session_id = data.get("session_id")

    if not query:
        return jsonify({"error": "问题内容不能为空"}), 400
    if scenario not in ("campus", "service"):
        scenario = "campus"

    conn = get_db()
    ts = now_iso()

    # Create session on the fly if not supplied
    if not session_id:
        session_id = f"sess_{uuid.uuid4().hex[:10]}"
        title = query[:24] + ("..." if len(query) > 24 else "")
        conn.execute(
            "INSERT INTO sessions(id, title, scenario, user_id, user_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
            (session_id, title, scenario, user["id"], user["display_name"], ts, ts),
        )
    else:
        existing = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not existing:
            title = query[:24] + ("..." if len(query) > 24 else "")
            conn.execute(
                "INSERT INTO sessions(id, title, scenario, user_id, user_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
                (session_id, title, scenario, user["id"], user["display_name"], ts, ts),
            )
        else:
            if existing["user_id"] and existing["user_id"] != user["id"] and user["role"] != "admin":
                conn.close()
                return jsonify({"error": "无权向他人会话发送消息"}), 403
            # Auto-title if still default
            if existing["title"] in ("新校园问答会话", "新智能客服会话"):
                new_title = query[:24] + ("..." if len(query) > 24 else "")
                conn.execute("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?", (new_title, ts, session_id))
            else:
                conn.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (ts, session_id))

    # Load recent conversation history before saving current message
    settings = get_settings_dict()
    history_turns = int(settings.get("history_turns", "5") or 5)
    hist_rows = conn.execute(
        "SELECT sender_type, content FROM messages WHERE session_id = ? AND sender_type IN ('user', 'assistant') ORDER BY rowid DESC LIMIT ?",
        (session_id, history_turns * 2),
    ).fetchall()
    history = [dict(r) for r in reversed(hist_rows)]

    # Persist user message (PII-masked copy if needed)
    user_msg_id = f"msg_{uuid.uuid4().hex[:10]}"
    safe_query = mask_pii(query)
    conn.execute(
        """
        INSERT INTO messages(id, session_id, scenario, sender_type, content, created_at)
        VALUES (?, ?, ?, 'user', ?, ?)
        """,
        (user_msg_id, session_id, scenario, safe_query, ts),
    )
    conn.commit()
    conn.close()

    assistant_msg_id = f"msg_{uuid.uuid4().hex[:10]}"

    def generate():
        yield f"data: {json.dumps({'type': 'session', 'session_id': session_id, 'user_message_id': user_msg_id, 'assistant_message_id': assistant_msg_id}, ensure_ascii=False)}\n\n"

        final_payload = None
        rewritten_q = query
        for event in stream_rag_response(query, scenario, history):
            if event["type"] == "meta":
                rewritten_q = event.get("rewritten_query", query)
            if event["type"] == "done":
                final_payload = event
                event = {**event, "message_id": assistant_msg_id, "session_id": session_id}
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

        # Save assistant reply
        if final_payload:
            c2 = get_db()
            c2.execute(
                """
                INSERT INTO messages(id, session_id, scenario, sender_type, content, rewritten_query, citations, suggestions, confidence, hit_status, latency_ms, engine_mode, created_at)
                VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    assistant_msg_id,
                    session_id,
                    scenario,
                    final_payload["full_text"],
                    rewritten_q,
                    json.dumps(final_payload.get("citations", []), ensure_ascii=False),
                    json.dumps(final_payload.get("suggestions", []), ensure_ascii=False),
                    final_payload.get("confidence", 0.0),
                    final_payload.get("hit_status", "hit"),
                    final_payload.get("latency_ms", 0),
                    final_payload.get("engine_mode", "local_rag"),
                    now_iso(),
                ),
            )
            c2.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (now_iso(), session_id))
            c2.commit()
            c2.close()

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# User Feedback
# ---------------------------------------------------------------------------
@app.route("/api/feedback", methods=["POST"])
@login_required
def submit_feedback():
    data = request.get_json(silent=True) or {}
    message_id = data.get("message_id")
    rating = data.get("rating")
    if not message_id or rating not in ("like", "dislike"):
        return jsonify({"error": "参数无效"}), 400

    conn = get_db()
    msg = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    if not msg:
        conn.close()
        return jsonify({"error": "消息不存在"}), 404

    # Find preceding user question
    prev_user = conn.execute(
        "SELECT content FROM messages WHERE session_id = ? AND sender_type = 'user' AND rowid < (SELECT rowid FROM messages WHERE id = ?) ORDER BY rowid DESC LIMIT 1",
        (msg["session_id"], message_id),
    ).fetchone()
    q_text = prev_user["content"] if prev_user else (msg["rewritten_query"] or "未知问题")

    fid = f"fb_{uuid.uuid4().hex[:10]}"
    conn.execute(
        """
        INSERT INTO feedbacks(id, message_id, session_id, scenario, question, rating, reason_tag, comment, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
            rating = excluded.rating,
            reason_tag = excluded.reason_tag,
            comment = excluded.comment,
            created_at = excluded.created_at
        """,
        (
            fid,
            message_id,
            msg["session_id"],
            msg["scenario"],
            q_text,
            rating,
            (data.get("reason_tag") or "").strip(),
            (data.get("comment") or "").strip(),
            now_iso(),
        ),
    )
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "rating": rating})


# ---------------------------------------------------------------------------
# Knowledge Base, Documents, Chunks, FAQs & Recall Playground
# ---------------------------------------------------------------------------
@app.route("/api/kbs", methods=["GET"])
@admin_required
def list_kbs():
    scenario = request.args.get("scenario", "all")
    conn = get_db()
    sql = """
        SELECT k.*,
               (SELECT COUNT(*) FROM documents d WHERE d.kb_id = k.id) AS doc_count,
               (SELECT COUNT(*) FROM faq_items f WHERE f.kb_id = k.id) AS faq_count,
               (SELECT COUNT(*) FROM document_chunks c WHERE c.kb_id = k.id) AS chunk_count
        FROM knowledge_bases k
        WHERE 1=1
    """
    params = []
    if scenario in ("campus", "service"):
        sql += " AND k.scenario = ?"
        params.append(scenario)
    sql += " ORDER BY k.scenario ASC, k.created_at ASC"
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    conn.close()
    return jsonify({"kbs": rows})


@app.route("/api/kbs", methods=["POST"])
@admin_required
def create_kb():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    scenario = data.get("scenario", "campus")
    department = (data.get("department") or "综合部门").strip()
    visibility = data.get("visibility", "public")
    description = (data.get("description") or "").strip()

    if not name:
        return jsonify({"error": "知识库名称不能为空"}), 400
    if scenario not in ("campus", "service"):
        scenario = "campus"

    kid = f"kb_{uuid.uuid4().hex[:8]}"
    conn = get_db()
    conn.execute(
        "INSERT INTO knowledge_bases(id, name, scenario, department, visibility, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (kid, name, scenario, department, visibility, description, now_iso()),
    )
    conn.commit()
    row = dict(conn.execute("SELECT * FROM knowledge_bases WHERE id = ?", (kid,)).fetchone())
    conn.close()
    return jsonify({"kb": row}), 201


@app.route("/api/documents", methods=["GET"])
@admin_required
def list_documents():
    kb_id = request.args.get("kb_id")
    scenario = request.args.get("scenario", "all")
    conn = get_db()
    sql = """
        SELECT d.id, d.kb_id, d.title, d.file_type, d.status, d.effective_date, d.expire_date, d.chunk_count, d.created_at,
               k.name AS kb_name, k.scenario, k.department
        FROM documents d
        JOIN knowledge_bases k ON d.kb_id = k.id
        WHERE 1=1
    """
    params = []
    if kb_id:
        sql += " AND d.kb_id = ?"
        params.append(kb_id)
    if scenario in ("campus", "service"):
        sql += " AND k.scenario = ?"
        params.append(scenario)
    sql += " ORDER BY d.created_at DESC"
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    conn.close()
    return jsonify({"documents": rows})


@app.route("/api/documents", methods=["POST"])
@admin_required
def create_document():
    # Support both multipart file upload and JSON direct input
    if request.content_type and "multipart/form-data" in request.content_type:
        kb_id = request.form.get("kb_id", "").strip()
        title = request.form.get("title", "").strip()
        effective_date = request.form.get("effective_date") or datetime.now().strftime("%Y-%m-%d")
        expire_date = request.form.get("expire_date") or (datetime.now() + timedelta(days=365)).strftime("%Y-%m-%d")
        max_chars = int(request.form.get("chunk_size") or 380)
        file = request.files.get("file")
        if not file or not file.filename:
            return jsonify({"error": "请选择要上传的文档文件"}), 400
        try:
            file_type, content = parse_uploaded_file(file.filename, file.read())
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        if not title:
            title = file.filename
    else:
        data = request.get_json(silent=True) or {}
        kb_id = (data.get("kb_id") or "").strip()
        title = (data.get("title") or "").strip()
        content = (data.get("content") or "").strip()
        file_type = data.get("file_type", "md")
        effective_date = data.get("effective_date") or datetime.now().strftime("%Y-%m-%d")
        expire_date = data.get("expire_date") or (datetime.now() + timedelta(days=365)).strftime("%Y-%m-%d")
        max_chars = int(data.get("chunk_size") or 380)

    if not kb_id or not title or not content:
        return jsonify({"error": "知识库、文档标题和正文内容均为必填项"}), 400

    chunks = chunk_text(content, max_chars=max(120, min(max_chars, 1200)))
    doc_id = f"doc_{uuid.uuid4().hex[:10]}"
    ts = now_iso()

    conn = get_db()
    kb = conn.execute("SELECT id FROM knowledge_bases WHERE id = ?", (kb_id,)).fetchone()
    if not kb:
        conn.close()
        return jsonify({"error": "指定的知识库不存在"}), 404

    conn.execute(
        """
        INSERT INTO documents(id, kb_id, title, file_type, content, status, effective_date, expire_date, chunk_count, created_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        """,
        (doc_id, kb_id, title, file_type, content, effective_date, expire_date, len(chunks), ts),
    )
    for idx, (heading, c_text) in enumerate(chunks):
        conn.execute(
            """
            INSERT INTO document_chunks(id, doc_id, kb_id, chunk_index, heading, content, char_count, enabled, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (f"{doc_id}_c{idx}", doc_id, kb_id, idx, heading, c_text, len(c_text), ts),
        )
    conn.commit()
    conn.close()
    return jsonify({"id": doc_id, "title": title, "chunk_count": len(chunks)}), 201


@app.route("/api/documents/<doc_id>", methods=["PATCH"])
@admin_required
def update_document(doc_id: str):
    data = request.get_json(silent=True) or {}
    conn = get_db()
    doc = conn.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not doc:
        conn.close()
        return jsonify({"error": "文档不存在"}), 404
    status = data.get("status", doc["status"])
    expire_date = data.get("expire_date", doc["expire_date"])
    conn.execute("UPDATE documents SET status = ?, expire_date = ? WHERE id = ?", (status, expire_date, doc_id))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/documents/<doc_id>", methods=["DELETE"])
@admin_required
def delete_document(doc_id: str):
    conn = get_db()
    conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/documents/<doc_id>/chunks", methods=["GET"])
@admin_required
def list_document_chunks(doc_id: str):
    conn = get_db()
    doc = conn.execute("SELECT id, title, file_type, status, effective_date, expire_date FROM documents WHERE id = ?", (doc_id,)).fetchone()
    if not doc:
        conn.close()
        return jsonify({"error": "文档不存在"}), 404
    chunks = [
        dict(r)
        for r in conn.execute("SELECT * FROM document_chunks WHERE doc_id = ? ORDER BY chunk_index ASC", (doc_id,)).fetchall()
    ]
    conn.close()
    return jsonify({"document": dict(doc), "chunks": chunks})


@app.route("/api/faqs", methods=["GET"])
@admin_required
def list_faqs():
    scenario = request.args.get("scenario", "all")
    kb_id = request.args.get("kb_id")
    conn = get_db()
    sql = """
        SELECT f.*, k.name AS kb_name, k.department
        FROM faq_items f
        JOIN knowledge_bases k ON f.kb_id = k.id
        WHERE 1=1
    """
    params = []
    if scenario in ("campus", "service"):
        sql += " AND f.scenario = ?"
        params.append(scenario)
    if kb_id:
        sql += " AND f.kb_id = ?"
        params.append(kb_id)
    sql += " ORDER BY f.hit_count DESC, f.created_at DESC"
    rows = []
    for r in conn.execute(sql, params).fetchall():
        d = dict(r)
        d["similar_questions"] = json.loads(d["similar_questions"] or "[]")
        d["tags"] = json.loads(d["tags"] or "[]")
        rows.append(d)
    conn.close()
    return jsonify({"faqs": rows})


@app.route("/api/faqs", methods=["POST"])
@admin_required
def create_faq():
    data = request.get_json(silent=True) or {}
    kb_id = (data.get("kb_id") or "").strip()
    question = (data.get("question") or "").strip()
    answer = (data.get("answer") or "").strip()
    similar_raw = data.get("similar_questions") or []
    if isinstance(similar_raw, str):
        similar_list = [s.strip() for s in similar_raw.splitlines() if s.strip()]
    else:
        similar_list = [str(s).strip() for s in similar_raw if str(s).strip()]

    if not kb_id or not question or not answer:
        return jsonify({"error": "知识库、标准问题和标准答案均为必填项"}), 400

    conn = get_db()
    kb = conn.execute("SELECT scenario FROM knowledge_bases WHERE id = ?", (kb_id,)).fetchone()
    if not kb:
        conn.close()
        return jsonify({"error": "知识库不存在"}), 404

    fid = f"faq_{uuid.uuid4().hex[:10]}"
    conn.execute(
        """
        INSERT INTO faq_items(id, kb_id, scenario, question, similar_questions, answer, tags, hit_count, enabled, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
        """,
        (
            fid,
            kb_id,
            kb["scenario"],
            question,
            json.dumps(similar_list, ensure_ascii=False),
            answer,
            json.dumps(data.get("tags") or [], ensure_ascii=False),
            now_iso(),
        ),
    )
    conn.commit()
    conn.close()
    return jsonify({"id": fid, "ok": True}), 201


@app.route("/api/faqs/<faq_id>", methods=["PUT"])
@admin_required
def update_faq(faq_id: str):
    data = request.get_json(silent=True) or {}
    conn = get_db()
    row = conn.execute("SELECT * FROM faq_items WHERE id = ?", (faq_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "FAQ 不存在"}), 404

    question = (data.get("question") or row["question"]).strip()
    answer = (data.get("answer") or row["answer"]).strip()
    enabled = int(data.get("enabled", row["enabled"]))
    similar_raw = data.get("similar_questions")
    if similar_raw is None:
        sim_json = row["similar_questions"]
    elif isinstance(similar_raw, str):
        sim_json = json.dumps([s.strip() for s in similar_raw.splitlines() if s.strip()], ensure_ascii=False)
    else:
        sim_json = json.dumps([str(s).strip() for s in similar_raw if str(s).strip()], ensure_ascii=False)

    conn.execute(
        "UPDATE faq_items SET question = ?, similar_questions = ?, answer = ?, enabled = ? WHERE id = ?",
        (question, sim_json, answer, enabled, faq_id),
    )
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/faqs/<faq_id>", methods=["DELETE"])
@admin_required
def delete_faq(faq_id: str):
    conn = get_db()
    conn.execute("DELETE FROM faq_items WHERE id = ?", (faq_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/rag/test", methods=["POST"])
@admin_required
def rag_recall_test():
    data = request.get_json(silent=True) or {}
    query = (data.get("query") or "").strip()
    scenario = data.get("scenario", "all")
    kb_id = data.get("kb_id") or None
    top_k = int(data.get("top_k") or 5)
    if not query:
        return jsonify({"error": "请输入测试问题"}), 400

    settings = get_settings_dict()
    threshold = float(settings.get("score_threshold", "0.24") or 0.24)
    results = retrieve_knowledge(query, scenario=scenario, top_k=top_k, kb_id=kb_id)
    return jsonify({"query": query, "threshold": threshold, "results": results})


# ---------------------------------------------------------------------------
# Tickets & Human Agent Desk (Role-Aware: User Inbox & Admin Workbench)
# ---------------------------------------------------------------------------
@app.route("/api/tickets", methods=["GET"])
@login_required
def list_tickets():
    user = get_current_user()
    status = request.args.get("status", "all")
    scenario = request.args.get("scenario", "all")
    conn = get_db()
    sql = "SELECT * FROM tickets WHERE 1=1"
    params = []
    if user["role"] != "admin":
        sql += " AND user_id = ?"
        params.append(user["id"])
    if status in ("open", "in_progress", "resolved"):
        sql += " AND status = ?"
        params.append(status)
    if scenario in ("campus", "service"):
        sql += " AND scenario = ?"
        params.append(scenario)
    if user["role"] != "admin":
        sql += " ORDER BY user_unread DESC, updated_at DESC"
    else:
        sql += " ORDER BY CASE status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END, updated_at DESC"
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    conn.close()
    return jsonify({"tickets": rows})


@app.route("/api/tickets/<ticket_id>", methods=["GET"])
@login_required
def get_ticket_detail(ticket_id: str):
    user = get_current_user()
    conn = get_db()
    row = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "工单不存在"}), 404
    if user["role"] != "admin" and row["user_id"] != user["id"]:
        conn.close()
        return jsonify({"error": "无权查看他人工单"}), 403

    # Clear unread notification flag when the submitting user reads the admin's reply
    if user["role"] != "admin" and row["user_unread"]:
        conn.execute("UPDATE tickets SET user_unread = 0 WHERE id = ?", (ticket_id,))
        conn.commit()
        row = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()

    ticket = dict(row)
    context_messages = []
    if ticket.get("session_id"):
        msgs = conn.execute(
            "SELECT id, sender_type, content, created_at FROM messages WHERE session_id = ? ORDER BY rowid ASC",
            (ticket["session_id"],),
        ).fetchall()
        context_messages = [dict(m) for m in msgs]
    conn.close()
    return jsonify({"ticket": ticket, "context_messages": context_messages})


@app.route("/api/tickets", methods=["POST"])
@login_required
def create_ticket():
    user = get_current_user()
    data = request.get_json(silent=True) or {}
    scenario = data.get("scenario", "campus")
    if scenario not in ("campus", "service"):
        scenario = "campus"

    subject = (data.get("subject") or "").strip()
    summary = (data.get("summary") or "").strip()
    target_dept = (data.get("target_dept") or ("教务处" if scenario == "campus" else "售后客服部")).strip()
    user_name = (data.get("user_name") or user["display_name"]).strip()
    contact = (data.get("contact") or user["contact"] or "").strip()
    priority = data.get("priority", "normal")
    session_id = data.get("session_id") or None

    if not subject:
        return jsonify({"error": "工单主题不能为空"}), 400
    if not summary:
        summary = subject

    tid = f"tk_{uuid.uuid4().hex[:8]}"
    conn = get_db()
    seq = conn.execute("SELECT COUNT(*) FROM tickets").fetchone()[0] + 1
    ticket_no = f"TK-{datetime.now().strftime('%Y%m%d')}-{seq:03d}"
    ts = now_iso()

    conn.execute(
        """
        INSERT INTO tickets(id, ticket_no, session_id, user_id, scenario, user_name, contact, target_dept, priority, status, subject, summary, agent_reply, user_unread, user_followup, promoted_to_faq, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, '', 0, '', 0, ?, ?)
        """,
        (tid, ticket_no, session_id, user["id"], scenario, user_name, contact, target_dept, priority, subject, summary, ts, ts),
    )

    if session_id:
        conn.execute("UPDATE sessions SET status = 'transferred', updated_at = ? WHERE id = ?", (ts, session_id))
        conn.execute(
            """
            INSERT INTO messages(id, session_id, scenario, sender_type, content, hit_status, created_at)
            VALUES (?, ?, ?, 'system', ?, 'handoff', ?)
            """,
            (
                f"msg_{uuid.uuid4().hex[:10]}",
                session_id,
                scenario,
                f"已为您创建人工工单 **{ticket_no}**（派发至：{target_dept}），管理员回复后您可以在「我的工单与回信」或本会话中查收。",
                ts,
            ),
        )

    conn.commit()
    ticket = dict(conn.execute("SELECT * FROM tickets WHERE id = ?", (tid,)).fetchone())
    conn.close()
    return jsonify({"ticket": ticket}), 201


@app.route("/api/tickets/<ticket_id>", methods=["PATCH"])
@admin_required
def update_ticket(ticket_id: str):
    data = request.get_json(silent=True) or {}
    conn = get_db()
    row = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "工单不存在"}), 404

    status = data.get("status", row["status"])
    if status == "resolved" and row["status"] != "resolved":
        conn.close()
        return jsonify({"error": "工单只能由提交问题的用户本人确认完成，管理员仅可回信并标记为处理中"}), 403

    agent_reply = data.get("agent_reply", row["agent_reply"])
    target_dept = data.get("target_dept", row["target_dept"])
    priority = data.get("priority", row["priority"])
    ts = now_iso()

    reply_changed = bool(agent_reply and agent_reply.strip() and agent_reply.strip() != (row["agent_reply"] or "").strip())
    # If admin posts a new reply while status is still 'open', auto-advance to 'in_progress' (awaiting user confirmation)
    if reply_changed and status == "open" and not data.get("keep_open"):
        status = "in_progress"
    status_changed = status != row["status"]
    mark_unread = 1 if (reply_changed or (status_changed and status == "in_progress")) else row["user_unread"]

    conn.execute(
        "UPDATE tickets SET status = ?, agent_reply = ?, target_dept = ?, priority = ?, user_unread = ?, updated_at = ? WHERE id = ?",
        (status, agent_reply, target_dept, priority, mark_unread, ts, ticket_id),
    )

    # Sync agent reply back to linked chat session
    if reply_changed and row["session_id"]:
        conn.execute(
            """
            INSERT INTO messages(id, session_id, scenario, sender_type, content, hit_status, created_at)
            VALUES (?, ?, ?, 'agent', ?, 'handoff', ?)
            """,
            (
                f"msg_{uuid.uuid4().hex[:10]}",
                row["session_id"],
                row["scenario"],
                f"【管理员回信 · {target_dept}】{agent_reply.strip()}",
                ts,
            ),
        )

    conn.commit()
    updated = dict(conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone())
    conn.close()
    return jsonify({"ticket": updated})


@app.route("/api/tickets/<ticket_id>/resolve", methods=["POST"])
@login_required
def resolve_ticket_by_owner(ticket_id: str):
    """ONLY the submitting non-admin user account may mark a ticket as completed/resolved."""
    user = get_current_user()
    if user["role"] == "admin":
        return jsonify({"error": "管理员不可代为结单，工单只能由提交问题的用户账号确认完成"}), 403

    conn = get_db()
    row = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "工单不存在"}), 404
    if row["user_id"] != user["id"]:
        conn.close()
        return jsonify({"error": "无权操作他人工单"}), 403

    ts = now_iso()
    conn.execute(
        "UPDATE tickets SET status = 'resolved', user_unread = 0, updated_at = ? WHERE id = ?",
        (ts, ticket_id),
    )
    if row["session_id"]:
        conn.execute("UPDATE sessions SET status = 'closed', updated_at = ? WHERE id = ?", (ts, row["session_id"]))
    conn.commit()
    updated = dict(conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone())
    conn.close()
    return jsonify({"ticket": updated})


@app.route("/api/tickets/<ticket_id>/followup", methods=["POST"])
@login_required
def ticket_user_followup(ticket_id: str):
    user = get_current_user()
    data = request.get_json(silent=True) or {}
    note = (data.get("content") or "").strip()
    if not note:
        return jsonify({"error": "补充留言不能为空"}), 400

    conn = get_db()
    row = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "工单不存在"}), 404
    if row["user_id"] != user["id"] and user["role"] != "admin":
        conn.close()
        return jsonify({"error": "无权操作他人工单"}), 403

    ts = now_iso()
    prev = (row["user_followup"] or "").strip()
    new_entry = f"[{ts}] {user['display_name']} 补充：{note}"
    combined = f"{prev}\n{new_entry}".strip() if prev else new_entry
    next_status = "open" if row["status"] == "resolved" else row["status"]

    conn.execute(
        "UPDATE tickets SET user_followup = ?, status = ?, updated_at = ? WHERE id = ?",
        (combined, next_status, ts, ticket_id),
    )
    conn.commit()
    updated = dict(conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone())
    conn.close()
    return jsonify({"ticket": updated})


@app.route("/api/tickets/<ticket_id>/promote-faq", methods=["POST"])
@admin_required
def promote_ticket_to_faq(ticket_id: str):
    data = request.get_json(silent=True) or {}
    conn = get_db()
    tk = conn.execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not tk:
        conn.close()
        return jsonify({"error": "工单不存在"}), 404
    if not (tk["agent_reply"] or "").strip():
        conn.close()
        return jsonify({"error": "请先填写人工解答后再沉淀为 FAQ"}), 400

    kb_id = data.get("kb_id")
    if not kb_id:
        kb = conn.execute("SELECT id FROM knowledge_bases WHERE scenario = ? LIMIT 1", (tk["scenario"],)).fetchone()
        kb_id = kb["id"] if kb else "kb_campus_edu"

    fid = f"faq_{uuid.uuid4().hex[:10]}"
    conn.execute(
        """
        INSERT INTO faq_items(id, kb_id, scenario, question, similar_questions, answer, tags, hit_count, enabled, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
        """,
        (
            fid,
            kb_id,
            tk["scenario"],
            (data.get("question") or tk["subject"]).strip(),
            json.dumps([], ensure_ascii=False),
            (data.get("answer") or tk["agent_reply"]).strip(),
            json.dumps(["工单沉淀", tk["target_dept"]], ensure_ascii=False),
            now_iso(),
        ),
    )
    conn.execute("UPDATE tickets SET promoted_to_faq = 1, updated_at = ? WHERE id = ?", (now_iso(), ticket_id))
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "faq_id": fid}), 201


# ---------------------------------------------------------------------------
# Analytics Dashboard
# ---------------------------------------------------------------------------
@app.route("/api/analytics", methods=["GET"])
@admin_required
def get_analytics():
    conn = get_db()

    total_queries = conn.execute("SELECT COUNT(*) FROM messages WHERE sender_type = 'user'").fetchone()[0]
    assistant_rows = conn.execute(
        "SELECT scenario, hit_status, latency_ms, confidence, created_at FROM messages WHERE sender_type = 'assistant'"
    ).fetchall()

    total_ans = len(assistant_rows)
    hit_cnt = sum(1 for r in assistant_rows if r["hit_status"] in ("hit", "chat"))
    miss_cnt = sum(1 for r in assistant_rows if r["hit_status"] == "miss")
    avg_latency = int(sum(r["latency_ms"] or 0 for r in assistant_rows) / total_ans) if total_ans else 0
    hit_rate = round((hit_cnt / total_ans) * 100, 1) if total_ans else 100.0

    fb_rows = conn.execute("SELECT rating FROM feedbacks").fetchall()
    likes = sum(1 for r in fb_rows if r["rating"] == "like")
    dislikes = sum(1 for r in fb_rows if r["rating"] == "dislike")
    sat_rate = round((likes / len(fb_rows)) * 100, 1) if fb_rows else 100.0

    ticket_total = conn.execute("SELECT COUNT(*) FROM tickets").fetchone()[0]
    ticket_open = conn.execute("SELECT COUNT(*) FROM tickets WHERE status != 'resolved'").fetchone()[0]
    doc_total = conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
    faq_total = conn.execute("SELECT COUNT(*) FROM faq_items").fetchone()[0]

    # 7-day trend
    today = datetime.now().date()
    trend = []
    for i in range(6, -1, -1):
        d = (today - timedelta(days=i)).strftime("%Y-%m-%d")
        d_msgs = [r for r in assistant_rows if (r["created_at"] or "").startswith(d)]
        d_hits = sum(1 for r in d_msgs if r["hit_status"] in ("hit", "chat"))
        trend.append({"date": d[5:], "total": len(d_msgs), "hits": d_hits})

    # Scenario distribution
    campus_cnt = sum(1 for r in assistant_rows if r["scenario"] == "campus")
    service_cnt = sum(1 for r in assistant_rows if r["scenario"] == "service")

    # Department ticket distribution
    dept_rows = conn.execute("SELECT target_dept, COUNT(*) AS cnt FROM tickets GROUP BY target_dept ORDER BY cnt DESC").fetchall()

    # Hot FAQs
    hot_faqs = [
        dict(r)
        for r in conn.execute(
            "SELECT id, question, scenario, hit_count FROM faq_items ORDER BY hit_count DESC LIMIT 6"
        ).fetchall()
    ]

    # Knowledge gaps (missed / general fallback queries + disliked queries)
    missed_msgs = conn.execute(
        """
        SELECT a.id, a.session_id, a.scenario, a.confidence, a.hit_status, a.created_at,
               (SELECT u.content FROM messages u WHERE u.session_id = a.session_id AND u.sender_type = 'user' AND u.rowid < a.rowid ORDER BY u.rowid DESC LIMIT 1) AS question
        FROM messages a
        WHERE a.sender_type = 'assistant' AND a.hit_status IN ('miss', 'general')
        ORDER BY a.created_at DESC LIMIT 8
        """
    ).fetchall()

    disliked_fbs = conn.execute(
        "SELECT id, scenario, question, reason_tag, comment, created_at FROM feedbacks WHERE rating = 'dislike' ORDER BY created_at DESC LIMIT 8"
    ).fetchall()

    gaps = []
    seen_q = set()
    for r in missed_msgs:
        q = (r["question"] or "").strip()
        if q and q not in seen_q:
            seen_q.add(q)
            gaps.append(
                {
                    "type": "未命中拒答",
                    "scenario": r["scenario"],
                    "question": q,
                    "detail": f"最高置信度 {r['confidence']}",
                    "created_at": r["created_at"],
                }
            )
    for r in disliked_fbs:
        q = (r["question"] or "").strip()
        if q and q not in seen_q:
            seen_q.add(q)
            gaps.append(
                {
                    "type": "用户点踩",
                    "scenario": r["scenario"],
                    "question": q,
                    "detail": f"{r['reason_tag']} {r['comment']}".strip() or "需优化回答",
                    "created_at": r["created_at"],
                }
            )

    # Recent QA Audit Logs
    audit_logs = []
    recent_ans = conn.execute(
        """
        SELECT a.id, a.session_id, a.scenario, a.confidence, a.hit_status, a.latency_ms, a.engine_mode, a.created_at,
               (SELECT u.content FROM messages u WHERE u.session_id = a.session_id AND u.sender_type = 'user' AND u.rowid < a.rowid ORDER BY u.rowid DESC LIMIT 1) AS question,
               f.rating AS feedback_rating
        FROM messages a
        LEFT JOIN feedbacks f ON f.message_id = a.id
        WHERE a.sender_type = 'assistant'
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 15
        """
    ).fetchall()
    for r in recent_ans:
        audit_logs.append(dict(r))

    conn.close()
    return jsonify(
        {
            "kpis": {
                "total_queries": total_queries,
                "hit_rate": hit_rate,
                "miss_count": miss_cnt,
                "satisfaction_rate": sat_rate,
                "likes": likes,
                "dislikes": dislikes,
                "avg_latency_ms": avg_latency,
                "ticket_total": ticket_total,
                "ticket_open": ticket_open,
                "doc_total": doc_total,
                "faq_total": faq_total,
            },
            "trend": trend,
            "scenario_split": {"campus": campus_cnt, "service": service_cnt},
            "dept_tickets": [dict(r) for r in dept_rows],
            "hot_faqs": hot_faqs,
            "knowledge_gaps": gaps,
            "audit_logs": audit_logs,
        }
    )


# ---------------------------------------------------------------------------
# System Settings & LLM Connection Test
# ---------------------------------------------------------------------------
@app.route("/api/settings", methods=["GET"])
@admin_required
def api_get_settings():
    s = get_settings_dict()
    masked = dict(s)
    if masked.get("llm_api_key"):
        k = masked["llm_api_key"]
        masked["llm_api_key_masked"] = (k[:5] + "****" + k[-4:]) if len(k) > 10 else "****"
    else:
        masked["llm_api_key_masked"] = ""
    return jsonify({"settings": masked})


@app.route("/api/settings", methods=["PUT"])
@admin_required
def api_update_settings():
    data = request.get_json(silent=True) or {}
    allowed_keys = {
        "answer_mode",
        "llm_enabled",
        "llm_base_url",
        "llm_api_key",
        "llm_model",
        "top_k",
        "score_threshold",
        "history_turns",
        "campus_prompt",
        "service_prompt",
        "refusal_message",
        "blocked_keywords",
    }
    conn = get_db()
    for k, v in data.items():
        if k in allowed_keys:
            conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)", (k, str(v)))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/settings/test-llm", methods=["POST"])
@admin_required
def api_test_llm():
    data = request.get_json(silent=True) or {}
    base_url = (data.get("llm_base_url") or "").strip()
    api_key = (data.get("llm_api_key") or "").strip()
    model = (data.get("llm_model") or "deepseek-chat").strip()
    if not base_url:
        return jsonify({"ok": False, "error": "请先填写 API Base URL"}), 400
    if not api_key and not is_local_llm_url(base_url):
        return jsonify({"ok": False, "error": "请先填写 API Key（本地 Ollama 无需填写）"}), 400
    try:
        from openai import OpenAI

        client = OpenAI(api_key=api_key or "ollama", base_url=base_url, timeout=25.0)
        resp = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": "请回复：连接测试成功"}],
            max_tokens=20,
        )
        reply = resp.choices[0].message.content if resp.choices else "OK"
        return jsonify({"ok": True, "reply": reply})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 502


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5050"))
    print(f"SmartQA Hub server starting on http://127.0.0.1:{port}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
