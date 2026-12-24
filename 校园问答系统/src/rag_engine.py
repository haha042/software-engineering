"""
Hybrid RAG Retrieval Engine, Multi-turn Query Rewriter, Guardrails,
and OpenAI-compatible Streaming LLM Adapter for SmartQA Hub.
"""

import json
import math
import re
import time
from collections import Counter
from datetime import datetime
from typing import Dict, Generator, List, Optional, Tuple

from src.database import get_db

# Common Chinese stop chars & conversational filler words
STOPWORDS = set(
    "的了是在我你他她它们这那和与及或就也都还要把被让给向从到对为着过吗呢吧啊呀哦么嘛请请问怎么怎样如何什么哪里哪个多少可以能不能有没有一下这个那个想问帮查一二时候"
)

CONVERSATIONAL_PHRASES = [
    "请问", "想问一下", "帮我查一下", "帮我", "怎么", "怎样", "如何", "什么时候", "什么", "哪里", "在哪",
    "多少", "多少钱", "能不能", "可以", "有没有", "一下", "一下吗", "怎么办", "怎么走", "有什么", "需要",
]

GREETINGS = {"你好", "您好", "hi", "hello", "嗨", "在吗", "早上好", "下午好", "晚上好", "谢谢", "感谢", "多谢"}
HANDOFF_TRIGGERS = ["转人工", "人工客服", "找人工", "联系人工", "我要投诉", "人工坐席", "提交工单", "找老师"]
PERSONAL_STATUS_TRIGGERS = ["审批进度", "审核进度", "还在审核", "查一下我", "我的订单状态", "为什么还没通过", "还没到账", "个人进度"]

# Lightweight synonym normalization for higher Chinese semantic recall
SYNONYM_MAP = {
    "绩点": "gpa",
    "挂科": "不及格 补考 重修",
    "缺勤": "旷课 考勤 缺课 请假 取消考试资格",
    "旷课": "缺勤 考勤 缺课 取消考试资格",
    "逃课": "旷课 缺勤 考勤",
    "翘课": "旷课 缺勤 考勤",
    "缺课": "缺勤 旷课 考勤 请假",
    "没去上课": "缺勤 旷课 请假 补假",
    "点名": "考勤 签到 缺勤",
    "签到": "考勤 点名 缺勤",
    "迟到": "考勤 缺勤 早退",
    "早退": "考勤 缺勤 迟到",
    "寝室": "宿舍",
    "一卡通": "校园卡",
    "饭卡": "校园卡",
    "丢了": "遗失 挂失",
    "掉了": "遗失 挂失",
    "坏了": "故障 报修",
    "断网": "校园网 故障",
    "wifi": "无线网 校园网",
    "开票": "发票",
    "专票": "增值税专用发票 发票",
    "退钱": "退款 退货",
    "退货": "退换货 退款",
    "快递": "物流 配送 发货",
    "发货": "物流 配送 快递",
    "续费": "会员 自动续费 套餐",
    "限流": "429 频率限制",
    "登录不了": "忘记密码 锁定 登录",
    "价格": "套餐 费用 计费",
    "收费": "费用 计费 套餐",
}

FOLLOWUP_BANK = {
    "转专业": ["转专业考核方式是什么？", "降级转专业怎么认定学分？", "转专业报名时间是什么时候？"],
    "缺勤": ["学生请假和销假怎么走流程？", "缓考和补考怎么申请？", "旷课多少学时会触发学业预警？"],
    "旷课": ["没去上课怎么补办请假？", "忘签到了怎么找老师申诉？"],
    "考勤": ["学生请假和销假怎么走流程？", "补考及格成绩怎么计算？"],
    "选课": ["缓考需要什么证明材料？", "补考及格成绩怎么计算？", "公选课毕业前要修满多少学分？"],
    "缓考": ["补考成绩怎么算绩点？", "选课退补选什么时候截止？"],
    "校园卡": ["补卡期间怎么进宿舍和食堂？", "校园卡补办需要多少钱？"],
    "宿舍": ["宿舍电费怎么在线充值？", "校园网和校外 VPN 怎么连接？"],
    "电费": ["宿舍报修一般多久上门？", "校园网初始密码是什么？"],
    "奖学金": ["大学生医保校外就医怎么报销？", "学生请假超过三天谁审批？"],
    "医保": ["奖学金和助学金什么时候申请？", "生病请假需要提交什么证明？"],
    "图书馆": ["成绩单和在读证明在哪里打印？", "校园卡丢了怎么挂失？"],
    "成绩单": ["转专业对绩点有什么要求？", "图书馆开放时间是几点？"],
    "发票": ["支持 7 天无理由退换货吗？", "退款多久能到账？"],
    "退": ["电子发票和专票怎么开具？", "如何联系人工客服？"],
    "套餐": ["API Key 怎么申请，常见错误码有哪些？", "企业私有化部署支持哪些能力？"],
    "api": ["专业版和企业版有什么区别？", "账号忘记密码被锁定怎么办？"],
    "429": ["套餐版本和计费说明是什么？", "如何申请提升 API 频率限制？"],
    "密码": ["如何联系人工客服？", "API 报错 401 怎么排查？"],
}


def is_local_llm_url(url: str) -> bool:
    u = (url or "").lower()
    return "127.0.0.1" in u or "localhost" in u


def is_llm_configured(settings: Dict[str, str]) -> bool:
    if settings.get("llm_enabled", "false").lower() != "true":
        return False
    base_url = settings.get("llm_base_url", "").strip()
    if not base_url:
        return False
    if is_local_llm_url(base_url):
        return True
    return bool(settings.get("llm_api_key", "").strip())


def get_llm_client(settings: Dict[str, str]):
    from openai import OpenAI

    base_url = settings.get("llm_base_url", "https://api.deepseek.com/v1").strip()
    api_key = settings.get("llm_api_key", "").strip() or ("ollama" if is_local_llm_url(base_url) else "")
    return OpenAI(api_key=api_key, base_url=base_url, timeout=45.0)


def get_settings_dict() -> Dict[str, str]:
    conn = get_db()
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    conn.close()
    return {r["key"]: r["value"] for r in rows}


def mask_pii(text: str) -> str:
    """Mask sensitive IDs / phone numbers for safe logging if needed."""
    text = re.sub(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)", r"\1****\2", text)
    text = re.sub(r"(?<!\d)(\d{6})\d{8}(\d{3}[\dXx])(?!\d)", r"\1********\2", text)
    return text


def normalize_text(text: str) -> str:
    lower = text.lower().strip()
    extras = []
    for k, v in SYNONYM_MAP.items():
        if k in lower:
            extras.append(v)
    if extras:
        lower = f"{lower} {' '.join(extras)}"
    return lower


def tokenize(text: str, strip_filler: bool = False) -> List[str]:
    """Hybrid Chinese bigram + meaningful unigram + English/numeric word tokenizer."""
    norm = normalize_text(text)
    if strip_filler:
        for p in CONVERSATIONAL_PHRASES:
            norm = norm.replace(p, " ")

    tokens: List[str] = []

    # English / numeric / code tokens
    for word in re.findall(r"[a-z0-9_.\-]+", norm):
        if len(word) >= 2 or word.isdigit():
            tokens.append(word)

    # Chinese contiguous spans -> meaningful bigrams + filtered unigrams
    for span in re.findall(r"[\u4e00-\u9fff]+", norm):
        if len(span) == 1:
            if span not in STOPWORDS:
                tokens.append(span)
            continue
        for ch in span:
            if ch not in STOPWORDS:
                tokens.append(ch)
        for i in range(len(span) - 1):
            bg = span[i : i + 2]
            if not (bg[0] in STOPWORDS and bg[1] in STOPWORDS):
                tokens.append(bg)
    return tokens


def check_guardrails(query: str, settings: Dict[str, str]) -> Optional[str]:
    """Check prompt injection and blocked keywords."""
    q_low = query.lower()
    raw_words = settings.get("blocked_keywords", "")
    keywords = [w.strip().lower() for w in raw_words.split(",") if w.strip()]
    for kw in keywords:
        if kw in q_low:
            return (
                "您的输入触发了系统安全合规策略（疑似越权指令或敏感内容），本次请求已被拦截。"
                "请提出正常的校园业务或客户服务相关问题。"
            )
    return None


def is_greeting(query: str) -> bool:
    clean = re.sub(r"[，。！？、,.!?\s]+", "", query.lower())
    return clean in GREETINGS or (len(clean) <= 5 and any(clean == g for g in GREETINGS))


def is_explicit_handoff(query: str) -> bool:
    return any(t in query for t in HANDOFF_TRIGGERS)


def is_personal_status_query(query: str) -> bool:
    return any(t in query for t in PERSONAL_STATUS_TRIGGERS)


def rewrite_query_with_history(query: str, history: List[Dict]) -> str:
    """
    Resolve ONLY genuinely elliptic/anaphoric follow-up questions using the previous user turn.
    Self-contained new-topic questions (e.g. '我想获得保研名额怎么办') must NOT inherit old topics.
    """
    if not history:
        return query
    q = query.strip()
    q_clean = re.sub(r"[，。！？、,.!?\s]+", "", q)

    # New independent topic starters should never be glued to previous topic
    new_topic_starters = ("我想", "我要", "请问如何", "如何获得", "怎么申请", "怎么报名", "什么是", "介绍一下")
    if q_clean.startswith(new_topic_starters) and len(q_clean) >= 7:
        return query

    explicit_anaphora = ("它", "这个", "那个", "上面", "刚才", "前面", "那补办", "那如果", "那怎么", "那要", "那多久", "那在哪", "那时间")
    short_elliptic_cues = ("多少钱", "在哪领", "在哪里领", "怎么收费", "多久", "什么时候", "需要什么材料", "还有吗", "费用", "流程呢", "怎么补办", "怎么领")

    has_explicit_ref = any(w in q_clean for w in explicit_anaphora)
    is_short_elliptic = len(q_clean) <= 10 and any(w in q_clean for w in short_elliptic_cues)

    if has_explicit_ref or is_short_elliptic:
        recent_users = [m["content"] for m in history if m["sender_type"] == "user"]
        if recent_users:
            prev_q = recent_users[-1].strip()
            if prev_q and prev_q != q:
                return f"{prev_q} {q}"
    return query


def _cosine_similarity(c1: Counter, c2: Counter) -> float:
    if not c1 or not c2:
        return 0.0
    common = set(c1.keys()) & set(c2.keys())
    if not common:
        return 0.0
    dot = sum(c1[k] * c2[k] for k in common)
    n1 = math.sqrt(sum(v * v for v in c1.values()))
    n2 = math.sqrt(sum(v * v for v in c2.values()))
    if n1 == 0 or n2 == 0:
        return 0.0
    return dot / (n1 * n2)


def _query_coverage(q_tokens: List[str], doc_tokens: set) -> float:
    if not q_tokens:
        return 0.0
    # Weight bigrams/words higher than single chars
    total_w = 0.0
    hit_w = 0.0
    seen = set()
    for t in q_tokens:
        if t in seen:
            continue
        seen.add(t)
        w = 2.0 if len(t) >= 2 else 0.7
        total_w += w
        if t in doc_tokens:
            hit_w += w
    return hit_w / total_w if total_w > 0 else 0.0


def retrieve_knowledge(
    query: str,
    scenario: str = "all",
    top_k: int = 4,
    kb_id: Optional[str] = None,
) -> List[Dict]:
    """
    Hybrid retrieval across FAQ items and Document chunks.
    Returns ranked list of candidate evidence dicts.
    """
    conn = get_db()
    q_tokens = tokenize(query, strip_filler=True)
    if not q_tokens:
        q_tokens = tokenize(query, strip_filler=False)
    q_counter = Counter(q_tokens)
    q_bigrams = {t for t in q_tokens if len(t) >= 2}
    q_clean = re.sub(r"\s+", "", query.lower())
    today = datetime.now().strftime("%Y-%m-%d")

    candidates: List[Dict] = []

    # 1. Search FAQs (priority boost for exact/similar match)
    faq_sql = """
        SELECT f.*, k.name AS kb_name, k.department, k.scenario AS kb_scenario
        FROM faq_items f
        JOIN knowledge_bases k ON f.kb_id = k.id
        WHERE f.enabled = 1
    """
    faq_params: List = []
    if scenario in ("campus", "service"):
        faq_sql += " AND k.scenario = ?"
        faq_params.append(scenario)
    if kb_id:
        faq_sql += " AND f.kb_id = ?"
        faq_params.append(kb_id)

    for row in conn.execute(faq_sql, faq_params).fetchall():
        similar_list = json.loads(row["similar_questions"] or "[]")
        all_qs = [row["question"]] + similar_list
        best_q_score = 0.0
        for cand_q in all_qs:
            c_clean = re.sub(r"\s+", "", cand_q.lower())
            if c_clean and (c_clean in q_clean or q_clean in c_clean) and len(q_clean) >= 4:
                best_q_score = max(best_q_score, 0.96)
            tks = tokenize(cand_q, strip_filler=True)
            tks_set = set(tks)
            cos = _cosine_similarity(q_counter, Counter(tks))
            cov = _query_coverage(q_tokens, tks_set)
            bg_hits = len(q_bigrams & tks_set)
            bg_bonus = min(0.45, bg_hits * 0.16)
            best_q_score = max(best_q_score, 0.45 * cov + 0.35 * cos + bg_bonus)

        ans_tks = set(tokenize(row["question"] + " " + row["answer"]))
        ans_cov = _query_coverage(q_tokens, ans_tks)
        ans_bg_hits = len(q_bigrams & ans_tks)
        ans_score = 0.45 * ans_cov + min(0.45, ans_bg_hits * 0.12)
        score = min(0.99, max(best_q_score, ans_score))

        if score > 0.15:
            candidates.append(
                {
                    "id": row["id"],
                    "source_type": "faq",
                    "title": f"标准 FAQ：{row['question']}",
                    "section": row["kb_name"],
                    "department": row["department"],
                    "kb_id": row["kb_id"],
                    "kb_name": row["kb_name"],
                    "scenario": row["kb_scenario"],
                    "content": row["answer"],
                    "question": row["question"],
                    "score": round(score, 3),
                    "expired": False,
                }
            )

    # 2. Search Document Chunks
    chunk_sql = """
        SELECT c.*, d.title AS doc_title, d.status AS doc_status, d.expire_date,
               k.name AS kb_name, k.department, k.scenario AS kb_scenario
        FROM document_chunks c
        JOIN documents d ON c.doc_id = d.id
        JOIN knowledge_bases k ON c.kb_id = k.id
        WHERE c.enabled = 1 AND d.status != 'disabled'
    """
    chunk_params: List = []
    if scenario in ("campus", "service"):
        chunk_sql += " AND k.scenario = ?"
        chunk_params.append(scenario)
    if kb_id:
        chunk_sql += " AND c.kb_id = ?"
        chunk_params.append(kb_id)

    rows = conn.execute(chunk_sql, chunk_params).fetchall()
    conn.close()

    # Compute IDF across chunks using ONLY each chunk's own heading + content
    # (prevents parent document title from causing false positives on unrelated sections)
    doc_freq = Counter()
    parsed_chunks = []
    for row in rows:
        chunk_own_text = f"{row['heading']} {row['content']}"
        tks = tokenize(chunk_own_text)
        parsed_chunks.append((row, tks))
        for tk in set(tks):
            doc_freq[tk] += 1

    total_docs = max(len(parsed_chunks), 1)

    for row, tks in parsed_chunks:
        tk_counter = Counter(tks)
        tk_set = set(tks)
        heading_tks = set(tokenize(row["heading"] or ""))
        doc_title_tks = set(tokenize(row["doc_title"] or ""))

        # IDF-weighted match strength strictly grounded in this chunk's own text
        matched_idf = 0.0
        matched_bigrams = 0
        for tk in set(q_tokens):
            if tk in tk_set:
                idf = math.log((total_docs + 1) / (doc_freq.get(tk, 0) + 1)) + 0.6
                is_word = len(tk) >= 2
                if is_word:
                    matched_bigrams += 1
                tf_factor = min(1.35, 1.0 + 0.18 * (tk_counter[tk] - 1))
                title_boost = 1.45 if tk in heading_tks else 1.0
                matched_idf += idf * (2.2 if is_word else 0.45) * tf_factor * title_boost

        # Require at least one 2+ char domain term actually inside THIS chunk
        if matched_bigrams == 0 and matched_idf < 3.0:
            continue

        # Small tie-breaker bonus if parent doc title also matches (never enough to promote an unrelated section)
        doc_title_overlap = len(q_bigrams & doc_title_tks)
        title_tiebreak = min(0.06, doc_title_overlap * 0.025) if matched_bigrams >= 1 else 0.0

        bm25_sat = 1.0 - math.exp(-matched_idf / 11.5)
        cos_score = _cosine_similarity(q_counter, tk_counter)
        cov_score = _query_coverage(q_tokens, tk_set)
        score = 0.58 * bm25_sat + 0.27 * cov_score + 0.15 * cos_score + title_tiebreak

        # Expiration penalty
        is_expired = bool(row["expire_date"] and row["expire_date"] < today) or row["doc_status"] == "expired"
        if is_expired:
            score *= 0.65

        if score > 0.15:
            candidates.append(
                {
                    "id": row["id"],
                    "source_type": "document",
                    "title": row["doc_title"],
                    "section": row["heading"] or "正文",
                    "department": row["department"],
                    "kb_id": row["kb_id"],
                    "kb_name": row["kb_name"],
                    "scenario": row["kb_scenario"],
                    "content": row["content"],
                    "score": round(min(0.98, score), 3),
                    "expired": is_expired,
                }
            )

    candidates.sort(key=lambda x: x["score"], reverse=True)
    return candidates[:top_k]


def suggest_followups(query: str, scenario: str, results: List[Dict]) -> List[str]:
    combined = query + " " + " ".join(r["title"] + " " + r.get("section", "") for r in results[:2])
    low = combined.lower()
    picked: List[str] = []
    for kw, qs in FOLLOWUP_BANK.items():
        if kw in low:
            for q in qs:
                if q not in picked and q not in query:
                    picked.append(q)
                if len(picked) >= 3:
                    return picked
    if scenario == "campus":
        defaults = ["转专业对绩点有什么要求？", "校园卡丢了怎么挂失和补办？", "成绩单在哪里自助打印？"]
    else:
        defaults = ["支持 7 天无理由退换货吗？", "电子发票和增值税专票怎么开？", "专业版和企业私有化版有什么区别？"]
    for d in defaults:
        if d not in picked and d not in query:
            picked.append(d)
    return picked[:3]


def synthesize_local_answer(query: str, results: List[Dict], scenario: str) -> str:
    """
    Grounded answer synthesizer when running in offline/local RAG mode
    (no external LLM API key required).
    """
    top = results[0]
    if top["source_type"] == "faq" and top["score"] >= 0.42:
        ans = top["content"]
        if len(results) > 1 and results[1]["score"] >= 0.36 and results[1]["source_type"] == "document":
            ans += f"\n\n**补充参考（{results[1]['title']} · {results[1]['section']}）**：\n{results[1]['content'][:220]}"
            if len(results[1]["content"]) > 220:
                ans += "..."
        return ans

    intro = (
        f"根据**{top['department']}**权威资料 {top['title']}（{top['section']}），为您整理如下解答：\n\n"
        if scenario == "campus"
        else f"您好！依据**{top['kb_name']}**中的 {top['title']}（{top['section']}），具体说明如下：\n\n"
    )
    parts = [intro, top["content"]]

    # Include a second distinct high-relevance snippet if helpful
    if len(results) > 1:
        sec = results[1]
        if sec["score"] >= 0.34 and sec["content"] != top["content"]:
            parts.append(f"\n\n---\n**相关补充（{sec['title']} · {sec['section']}）**：\n{sec['content']}")

    if any(r.get("expired") for r in results[:2]):
        parts.append("\n\n> ⚠️ **时效提示**：部分引用文档已超过设定有效期，请以最新官方通知为准或转人工复核。")

    return "".join(parts)


def stream_rag_response(
    query: str,
    scenario: str,
    history: List[Dict],
) -> Generator[Dict, None, None]:
    """
    End-to-end streaming RAG pipeline yielding structured SSE event dicts:
    - {'type': 'meta', ...}
    - {'type': 'delta', 'text': '...'}
    - {'type': 'done', ...}
    """
    t0 = time.time()
    settings = get_settings_dict()
    top_k = int(settings.get("top_k", "4") or 4)
    threshold = float(settings.get("score_threshold", "0.45") or 0.45)

    # 1. Security guardrail
    blocked_msg = check_guardrails(query, settings)
    if blocked_msg:
        yield {
            "type": "meta",
            "rewritten_query": query,
            "citations": [],
            "confidence": 1.0,
            "hit_status": "blocked",
            "engine_mode": "guardrail",
        }
        yield {"type": "delta", "text": blocked_msg}
        yield {
            "type": "done",
            "full_text": blocked_msg,
            "citations": [],
            "suggestions": suggest_followups("", scenario, []),
            "confidence": 1.0,
            "hit_status": "blocked",
            "latency_ms": int((time.time() - t0) * 1000),
            "engine_mode": "guardrail",
        }
        return

    # 2. Explicit handoff or personal real-time status lookup
    if is_explicit_handoff(query) or is_personal_status_query(query):
        dept_hint = "学生工作处 / 教务处 / 后勤保障处" if scenario == "campus" else "售后客服部 / 技术支持部"
        if is_personal_status_query(query):
            msg = (
                f"您咨询的内容涉及**个人实时审批/订单状态**，出于隐私保护与系统边界限制，公共知识库无法直接查询您的实时办理进度。\n\n"
                f"建议您直接点击下方「立即提交人工工单」按钮，系统将自动携带本次对话摘要，精准派发至 **{dept_hint}** 专属老师/坐席为您核实并回复！"
            )
        else:
            msg = (
                f"好的，已识别到您的**转人工服务**需求。您可以直接点击下方「立即提交人工工单」按钮，"
                f"系统将自动附带本次对话摘要并为您精准路由至 **{dept_hint}** 专属坐席跟进处理。"
            )
        yield {
            "type": "meta",
            "rewritten_query": query,
            "citations": [],
            "confidence": 1.0,
            "hit_status": "handoff",
            "engine_mode": "router",
        }
        for i in range(0, len(msg), 6):
            yield {"type": "delta", "text": msg[i : i + 6]}
            time.sleep(0.015)
        yield {
            "type": "done",
            "full_text": msg,
            "citations": [],
            "suggestions": [],
            "confidence": 1.0,
            "hit_status": "handoff",
            "latency_ms": int((time.time() - t0) * 1000),
            "engine_mode": "router",
        }
        return

    # 3. Simple greeting
    if is_greeting(query):
        msg = (
            "您好！我是**校园智能问答助手** 🎓。您可以向我咨询选课转专业、缓考补考、奖助学金、校园卡挂失、宿舍报修、图书馆借阅等问题，请问有什么可以帮您？"
            if scenario == "campus"
            else "您好！欢迎来到**智汇智能客服中心** 💼。我可以为您解答产品套餐、7天退换货、电子发票开具、账号安全及 API 技术接入等问题，请问需要什么帮助？"
        )
        yield {
            "type": "meta",
            "rewritten_query": query,
            "citations": [],
            "confidence": 1.0,
            "hit_status": "chat",
            "engine_mode": "router",
        }
        for i in range(0, len(msg), 8):
            yield {"type": "delta", "text": msg[i : i + 8]}
            time.sleep(0.015)
        yield {
            "type": "done",
            "full_text": msg,
            "citations": [],
            "suggestions": suggest_followups("", scenario, []),
            "confidence": 1.0,
            "hit_status": "chat",
            "latency_ms": int((time.time() - t0) * 1000),
            "engine_mode": "router",
        }
        return

    # 4. Precision Retrieval: try current query standalone FIRST, only carry over history for true elliptic follow-ups
    rewritten = query
    results = retrieve_knowledge(query, scenario=scenario, top_k=top_k)

    if not results or results[0]["score"] < threshold:
        cand_rewritten = rewrite_query_with_history(query, history)
        if cand_rewritten != query:
            hist_results = retrieve_knowledge(cand_rewritten, scenario=scenario, top_k=top_k)
            if hist_results and hist_results[0]["score"] >= threshold:
                rewritten = cand_rewritten
                results = hist_results

    # Fallback cross-scenario lookup if nothing found in current scenario
    if not results or results[0]["score"] < threshold:
        cross_results = retrieve_knowledge(rewritten, scenario="all", top_k=top_k)
        if cross_results and cross_results[0]["score"] >= max(threshold + 0.08, 0.50):
            results = cross_results

    top_score = results[0]["score"] if results else 0.0
    answer_mode = settings.get("answer_mode", "hybrid")
    use_llm = is_llm_configured(settings)

    # 5. Low confidence handling: Hybrid General Fallback vs Strict KB-Only Refusal
    if not results or top_score < threshold:
        if answer_mode == "hybrid":
            # 5a. If external LLM is enabled, answer with general knowledge + clear disclaimer
            if use_llm:
                try:
                    client = get_llm_client(settings)
                    sys_prompt = settings.get("campus_prompt") if scenario == "campus" else settings.get("service_prompt")
                    messages_payload = [
                        {
                            "role": "system",
                            "content": (
                                f"{sys_prompt}\n\n当前专属知识库未检索到与该问题直接对应的明文规定。"
                                "请你结合通用常识与行业/高校常见做法，为用户给出清晰、实用、条理分明的参考建议，"
                                "并提醒用户具体细则以官方最新通知或人工确认为准（严禁编造虚构的电话号码或具体日期）。"
                            ),
                        }
                    ]
                    for h in history[-4:]:
                        role = "user" if h["sender_type"] == "user" else "assistant"
                        messages_payload.append({"role": role, "content": h["content"][:600]})
                    messages_payload.append({"role": "user", "content": query})

                    prefix = "> 💡 **通用智能解答**（当前专属知识库暂无直接原文，以下由大模型结合通用常识提供参考，具体以官方最新规定为准）\n\n"
                    yield {
                        "type": "meta",
                        "rewritten_query": rewritten,
                        "citations": [],
                        "confidence": round(top_score, 3),
                        "hit_status": "general",
                        "engine_mode": f"llm_general:{settings.get('llm_model', 'custom')}",
                    }
                    yield {"type": "delta", "text": prefix}
                    stream = client.chat.completions.create(
                        model=settings.get("llm_model", "deepseek-chat").strip(),
                        messages=messages_payload,
                        temperature=0.4,
                        stream=True,
                    )
                    chunks_out = [prefix]
                    for chunk in stream:
                        delta = chunk.choices[0].delta.content if chunk.choices and chunk.choices[0].delta else None
                        if delta:
                            chunks_out.append(delta)
                            yield {"type": "delta", "text": delta}
                    full_text = "".join(chunks_out)
                    yield {
                        "type": "done",
                        "full_text": full_text,
                        "citations": [],
                        "suggestions": suggest_followups(query, scenario, []),
                        "confidence": round(top_score, 3),
                        "hit_status": "general",
                        "latency_ms": int((time.time() - t0) * 1000),
                        "engine_mode": f"llm_general:{settings.get('llm_model', 'custom')}",
                    }
                    return
                except Exception:
                    pass

            # 5b. Offline local hybrid fallback: do NOT attach low-score unrelated docs as citations
            related_block = ""
            related_cits = []

            if scenario == "campus":
                general_advice = (
                    "> 💡 **通用参考提示**（当前专属知识库暂未录入该问题的明文规定，且尚未接入外部大模型）\n\n"
                    f"关于您咨询的「**{query[:40]}**」，一般高校常规处理建议如下：\n"
                    "1. 优先登录**教务系统 / 智慧校园通知公告栏**查看本学期最新管理办法；\n"
                    "2. 若涉及个人学籍、成绩或特殊情况，建议直接联系**年级辅导员或学院教务办**确认；\n"
                    "3. 如需让本系统直接掌握此类问题，可在左侧「**知识库与 FAQ**」录入文档（立即生效），或在「**模型与系统配置**」接入 DeepSeek / 通义千问 / OpenAI 开启全领域开放问答。"
                    f"{related_block}"
                )
            else:
                general_advice = (
                    "> 💡 **通用参考提示**（当前专属知识库暂未录入该问题的明文说明，且尚未接入外部大模型）\n\n"
                    f"关于您咨询的「**{query[:40]}**」，建议优先排查以下方向：\n"
                    "1. 在**用户控制台 / 帮助中心**核对最新服务条款与订单/账号状态；\n"
                    "2. 点击下方「**提交人工工单**」由对应部门坐席为您一对一核实；\n"
                    "3. 管理员可在「**知识库与 FAQ**」随时补充对应文档，或在「**模型与系统配置**」启用大模型接口以获得全领域自由问答能力。"
                    f"{related_block}"
                )

            yield {
                "type": "meta",
                "rewritten_query": rewritten,
                "citations": related_cits,
                "confidence": round(top_score, 3),
                "hit_status": "general",
                "engine_mode": "local_hybrid_fallback",
            }
            for i in range(0, len(general_advice), 10):
                yield {"type": "delta", "text": general_advice[i : i + 10]}
                time.sleep(0.012)
            yield {
                "type": "done",
                "full_text": general_advice,
                "citations": related_cits,
                "suggestions": suggest_followups(query, scenario, results),
                "confidence": round(top_score, 3),
                "hit_status": "general",
                "latency_ms": int((time.time() - t0) * 1000),
                "engine_mode": "local_hybrid_fallback",
            }
            return

        # Strict KB-only refusal mode
        refusal = settings.get(
            "refusal_message",
            "抱歉，当前知识库中暂未找到足够匹配的权威资料。请点击下方转人工提交工单，由人工专员为您处理。",
        )
        yield {
            "type": "meta",
            "rewritten_query": rewritten,
            "citations": [],
            "confidence": round(top_score, 3),
            "hit_status": "miss",
            "engine_mode": "local_rag",
        }
        for i in range(0, len(refusal), 6):
            yield {"type": "delta", "text": refusal[i : i + 6]}
            time.sleep(0.015)
        yield {
            "type": "done",
            "full_text": refusal,
            "citations": [],
            "suggestions": suggest_followups(query, scenario, []),
            "confidence": round(top_score, 3),
            "hit_status": "miss",
            "latency_ms": int((time.time() - t0) * 1000),
            "engine_mode": "local_rag",
        }
        return

    # Update FAQ hit counter if FAQ matched
    if results[0]["source_type"] == "faq":
        conn = get_db()
        conn.execute("UPDATE faq_items SET hit_count = hit_count + 1 WHERE id = ?", (results[0]["id"],))
        conn.commit()
        conn.close()

    # Strict grounded citation filter: must pass threshold AND stay close to top hit
    min_cit_score = max(threshold, round(top_score * 0.82, 3))
    verified_results = []
    seen_ref = set()
    for r in results:
        if r["score"] < min_cit_score:
            continue
        key = (r["title"], r["section"])
        if key in seen_ref:
            continue
        seen_ref.add(key)
        verified_results.append(r)
        if len(verified_results) >= 3:
            break
    if not verified_results:
        verified_results = [results[0]]

    citations = [
        {
            "id": r["id"],
            "source_type": r["source_type"],
            "title": r["title"],
            "section": r["section"],
            "department": r["department"],
            "score": r["score"],
            "snippet": r["content"][:260] + ("..." if len(r["content"]) > 260 else ""),
            "expired": r.get("expired", False),
        }
        for r in verified_results
    ]

    suggestions = suggest_followups(rewritten, scenario, verified_results)

    # 6. Try External OpenAI-Compatible LLM if enabled
    if use_llm:
        try:
            client = get_llm_client(settings)
            sys_prompt = settings.get("campus_prompt") if scenario == "campus" else settings.get("service_prompt")
            context_blocks = "\n\n".join(
                f"[参考{i+1}] 来源：{r['title']}（{r['section']}，所属：{r['department']}）\n内容：{r['content']}"
                for i, r in enumerate(verified_results)
            )
            messages_payload = [
                {
                    "role": "system",
                    "content": f"{sys_prompt}\n\n请仅基于以下检索到的知识库参考资料回答用户问题，使用清晰易读的 Markdown 格式：\n\n{context_blocks}",
                }
            ]
            for h in history[-4:]:
                role = "user" if h["sender_type"] == "user" else "assistant"
                messages_payload.append({"role": role, "content": h["content"][:600]})
            messages_payload.append({"role": "user", "content": query})

            yield {
                "type": "meta",
                "rewritten_query": rewritten,
                "citations": citations,
                "confidence": round(top_score, 3),
                "hit_status": "hit",
                "engine_mode": f"llm:{settings.get('llm_model', 'custom')}",
            }

            stream = client.chat.completions.create(
                model=settings.get("llm_model", "deepseek-chat").strip(),
                messages=messages_payload,
                temperature=0.2,
                stream=True,
            )
            full_chunks = []
            for chunk in stream:
                delta = chunk.choices[0].delta.content if chunk.choices and chunk.choices[0].delta else None
                if delta:
                    full_chunks.append(delta)
                    yield {"type": "delta", "text": delta}

            full_text = "".join(full_chunks) or synthesize_local_answer(query, results, scenario)
            yield {
                "type": "done",
                "full_text": full_text,
                "citations": citations,
                "suggestions": suggestions,
                "confidence": round(top_score, 3),
                "hit_status": "hit",
                "latency_ms": int((time.time() - t0) * 1000),
                "engine_mode": f"llm:{settings.get('llm_model', 'custom')}",
            }
            return
        except Exception as exc:
            # Graceful fallback to local RAG synthesis if API fails
            fallback_note = f"\n\n> ℹ️ 外部大模型调用异常（{str(exc)[:80]}），已自动降级为本地 RAG 精准合成引擎作答。"
            local_text = synthesize_local_answer(query, results, scenario) + fallback_note
            yield {
                "type": "meta",
                "rewritten_query": rewritten,
                "citations": citations,
                "confidence": round(top_score, 3),
                "hit_status": "hit",
                "engine_mode": "local_rag_fallback",
            }
            for i in range(0, len(local_text), 10):
                yield {"type": "delta", "text": local_text[i : i + 10]}
                time.sleep(0.012)
            yield {
                "type": "done",
                "full_text": local_text,
                "citations": citations,
                "suggestions": suggestions,
                "confidence": round(top_score, 3),
                "hit_status": "hit",
                "latency_ms": int((time.time() - t0) * 1000),
                "engine_mode": "local_rag_fallback",
            }
            return

    # 7. Default Built-in Local RAG Grounded Synthesis (Zero-dependency, fast streaming)
    local_text = synthesize_local_answer(query, results, scenario)
    yield {
        "type": "meta",
        "rewritten_query": rewritten,
        "citations": citations,
        "confidence": round(top_score, 3),
        "hit_status": "hit",
        "engine_mode": "local_rag",
    }
    step = 8
    for i in range(0, len(local_text), step):
        yield {"type": "delta", "text": local_text[i : i + step]}
        time.sleep(0.015)

    yield {
        "type": "done",
        "full_text": local_text,
        "citations": citations,
        "suggestions": suggestions,
        "confidence": round(top_score, 3),
        "hit_status": "hit",
        "latency_ms": int((time.time() - t0) * 1000),
        "engine_mode": "local_rag",
    }
