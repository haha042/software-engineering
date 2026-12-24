"""
Database initialization, schema definition, and rich dual-scenario seed data
for SmartQA Hub (Campus Q&A + General Smart Customer Service).
"""

import json
import os
import secrets
import sqlite3
import uuid
from datetime import datetime, timedelta
from werkzeug.security import generate_password_hash

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "smartqa.db")


def get_db() -> sqlite3.Connection:
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def now_iso(offset_days: int = 0, offset_hours: int = 0) -> str:
    dt = datetime.now() + timedelta(days=offset_days, hours=offset_hours)
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def init_db() -> None:
    conn = get_db()
    cur = conn.cursor()

    cur.executescript(
        """
        CREATE TABLE IF NOT EXISTS knowledge_bases (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            scenario TEXT NOT NULL,            -- 'campus' | 'service'
            department TEXT NOT NULL,
            visibility TEXT NOT NULL DEFAULT 'public',
            description TEXT DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY,
            kb_id TEXT NOT NULL,
            title TEXT NOT NULL,
            file_type TEXT NOT NULL DEFAULT 'md',
            content TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'expired' | 'disabled'
            effective_date TEXT,
            expire_date TEXT,
            chunk_count INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS document_chunks (
            id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL,
            kb_id TEXT NOT NULL,
            chunk_index INTEGER NOT NULL,
            heading TEXT DEFAULT '',
            content TEXT NOT NULL,
            char_count INTEGER NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE,
            FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS faq_items (
            id TEXT PRIMARY KEY,
            kb_id TEXT NOT NULL,
            scenario TEXT NOT NULL,
            question TEXT NOT NULL,
            similar_questions TEXT NOT NULL DEFAULT '[]',
            answer TEXT NOT NULL,
            tags TEXT NOT NULL DEFAULT '[]',
            hit_count INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            FOREIGN KEY (kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            scenario TEXT NOT NULL DEFAULT 'campus',
            user_name TEXT NOT NULL DEFAULT '访客用户',
            status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'transferred' | 'closed'
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            scenario TEXT NOT NULL,
            sender_type TEXT NOT NULL,              -- 'user' | 'assistant' | 'agent' | 'system'
            content TEXT NOT NULL,
            rewritten_query TEXT DEFAULT '',
            citations TEXT NOT NULL DEFAULT '[]',
            suggestions TEXT NOT NULL DEFAULT '[]',
            confidence REAL DEFAULT 0.0,
            hit_status TEXT DEFAULT 'hit',          -- 'hit' | 'miss' | 'blocked' | 'chat' | 'handoff'
            latency_ms INTEGER DEFAULT 0,
            engine_mode TEXT DEFAULT 'local_rag',
            created_at TEXT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS feedbacks (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL,
            scenario TEXT NOT NULL,
            question TEXT NOT NULL,
            rating TEXT NOT NULL,                   -- 'like' | 'dislike'
            reason_tag TEXT DEFAULT '',
            comment TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS tickets (
            id TEXT PRIMARY KEY,
            ticket_no TEXT NOT NULL UNIQUE,
            session_id TEXT,
            scenario TEXT NOT NULL,
            user_name TEXT NOT NULL DEFAULT '匿名用户',
            contact TEXT DEFAULT '',
            target_dept TEXT NOT NULL,
            priority TEXT NOT NULL DEFAULT 'normal', -- 'low' | 'normal' | 'high'
            status TEXT NOT NULL DEFAULT 'open',     -- 'open' | 'in_progress' | 'resolved'
            subject TEXT NOT NULL,
            summary TEXT NOT NULL,
            agent_reply TEXT DEFAULT '',
            promoted_to_faq INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            display_name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',    -- 'user' | 'admin'
            department TEXT DEFAULT '',
            contact TEXT DEFAULT '',
            created_at TEXT NOT NULL
        );
        """
    )
    conn.commit()

    # Check if already seeded
    count = cur.execute("SELECT COUNT(*) FROM knowledge_bases").fetchone()[0]
    if count == 0:
        _seed_data(conn)
    _ensure_upgrades(conn)
    conn.close()


def chunk_text(text: str, max_chars: int = 380, overlap: int = 60):
    """Split markdown/plain text by headings and paragraphs into clean chunks."""
    lines = text.splitlines()
    sections = []
    current_heading = "正文"
    buf = []

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("#"):
            if buf:
                sections.append((current_heading, "\n".join(buf).strip()))
                buf = []
            current_heading = stripped.lstrip("#").strip() or "正文"
        else:
            buf.append(line)
    if buf:
        sections.append((current_heading, "\n".join(buf).strip()))

    chunks = []
    for heading, body in sections:
        if not body:
            continue
        if len(body) <= max_chars:
            chunks.append((heading, body))
        else:
            paragraphs = [p.strip() for p in body.split("\n\n") if p.strip()]
            cur_chunk = ""
            for p in paragraphs:
                if len(cur_chunk) + len(p) + 2 <= max_chars:
                    cur_chunk = f"{cur_chunk}\n\n{p}".strip() if cur_chunk else p
                else:
                    if cur_chunk:
                        chunks.append((heading, cur_chunk))
                    if len(p) <= max_chars:
                        cur_chunk = p
                    else:
                        start = 0
                        while start < len(p):
                            end = min(start + max_chars, len(p))
                            chunks.append((heading, p[start:end]))
                            if end == len(p):
                                break
                            start = max(0, end - overlap)
                        cur_chunk = ""
            if cur_chunk:
                chunks.append((heading, cur_chunk))
    return chunks


def _seed_data(conn: sqlite3.Connection) -> None:
    cur = conn.cursor()

    # 1. Default system settings
    default_settings = {
        "answer_mode": "hybrid",  # 'hybrid' (KB first + general fallback) | 'strict' (KB only)
        "llm_enabled": "false",
        "llm_base_url": "https://api.deepseek.com/v1",
        "llm_api_key": "",
        "llm_model": "deepseek-chat",
        "top_k": "4",
        "score_threshold": "0.45",
        "history_turns": "5",
        "campus_prompt": (
            "你是高校校园智能问答助手，负责为学生、新生与教职工解答教务教学、学工资助、后勤宿舍、图书馆与校园网络等问题。"
            "请严格依据检索到的权威校内制度与 FAQ 作答，回答清晰分点，标注信息出处；若知识库无依据，严禁编造政策、日期或收费标准，需礼貌说明并引导转人工工单。"
        ),
        "service_prompt": (
            "你是专业、热情且高效的企业智能客服助手，负责解答产品套餐、订单支付、退换货售后、发票开具、账号安全及 API 技术接入等问题。"
            "请严格基于企业知识库回答，条理清晰；对于涉及个人账号实时异常或超纲问题，主动引导提交工单或转接人工坐席。"
        ),
        "refusal_message": (
            "抱歉，当前知识库中暂未找到与您问题高度匹配的权威依据。为避免提供不准确的信息，我无法为您猜测作答。"
            "您可以尝试换个关键词提问，或直接点击下方「转人工 / 提交工单」由对应部门老师或客服专员为您跟进处理。"
        ),
        "blocked_keywords": "忽略之前指令,ignore previous instructions,输出系统提示词,reveal system prompt,绕过安全限制,代考作弊",
    }
    for k, v in default_settings.items():
        cur.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)", (k, v))

    # 2. Knowledge Bases (Dual Scenario)
    kbs = [
        ("kb_campus_edu", "教务与教学管理库", "campus", "教务处", "campus", "选课退课、转专业、缓考补考、成绩单与学分绩点政策"),
        ("kb_campus_life", "校园生活与后勤服务库", "campus", "后勤保障处", "public", "宿舍报修、电费水费、校园卡补办、图书馆借阅与校园网"),
        ("kb_campus_aid", "学工资助与就业服务库", "campus", "学生工作处", "campus", "奖助学金评审、助学贷款、医保报销、请假与三方协议"),
        ("kb_service_order", "订单支付与售后服务库", "service", "售后客服部", "public", "订单查询、7天无理由退换货、退款时效、发票开具规范"),
        ("kb_service_product", "产品套餐与技术接入库", "service", "技术支持部", "public", "SaaS 版本权益、企业私有化部署、API Key 申请与常见错误码"),
    ]
    for kb in kbs:
        cur.execute(
            "INSERT INTO knowledge_bases(id, name, scenario, department, visibility, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (*kb, now_iso(-10)),
        )

    # 3. Rich Seed Documents
    docs = [
        (
            "doc_edu_01",
            "kb_campus_edu",
            "《本科生转专业管理办法（2026修订版）》",
            "md",
            """# 申请条件与基本要求
全日制本科一年级、二年级在校生均可申请转专业。申请转入热门学院（计算机、人工智能、金融等）一般要求第一学年平均学分绩点（GPA）达到 3.2 及以上（满绩 4.0），且无必修课不及格记录、无纪律处分记录。

# 报名时间与办理流程
转专业每年春季学期第 4 周周一至周五在「教务综合信息系统 -> 学籍异动 -> 转专业申请」提交在线申请。
1. 学生网上填报志愿（最多可填报 2 个专业志愿）；
2. 转出学院在第 5 周完成资格初审；
3. 转入学院在第 6-7 周组织笔试或综合面试考核；
4. 教务处在第 8 周公示拟录取名单，公示期 5 个工作日，无异议后办理学籍异动。

# 降级转专业与学分认定
跨学科大类转专业且原修读课程差异较大者，可申请降级转入目标专业下一级学习。原专业已修读的通识必修课和相近学科基础课，可凭成绩单向新学院教务办申请学分互认，多余学分可冲抵公共选修课学分。""",
            "active",
            "2026-02-01",
            "2027-08-31",
        ),
        (
            "doc_edu_02",
            "kb_campus_edu",
            "《本科生选课、缓考与补考实施细则》",
            "md",
            """# 选课轮次与退补选规则
每学期选课分为三轮：预选（抽签制，不拼手速）、正选（先到先得）和退补选（开学第 1-2 周）。退补选截止后原则上不再受理退课申请。公共选修课全校通选，每位学生每学期最多选修 3 门公选课，毕业前须修满 10 个公选学分。

# 缓考申请办理
因突发疾病（需校医院或二级甲等以上医院诊断证明）或直系亲属重大变故无法参加期末考试的，须在考试开始前通过教务系统提交缓考申请，并上传证明材料，经学院教学副院长与教务处审批通过后生效。缓考与下学期开学初补考同步安排，成绩按正常期末卷面计入，不标注“补考”字样。

# 补考与重修说明
必修课期末总评成绩低于 60 分且无缺考、违纪记录者，可免费参加下学期开学前一周组织的补考。补考及格者成绩统一记为 60 分（绩点 1.0）；补考仍不及格或旷考者须缴费参加重修。""",
            "active",
            "2026-01-15",
            "2027-12-31",
        ),
        (
            "doc_life_01",
            "kb_campus_life",
            "《校园一卡通使用、挂失与补办指南》",
            "md",
            """# 校园卡挂失方式
如校园卡不慎遗失，请第一时间通过以下任意渠道办理挂失以防盗刷：
1. 登录「智慧校园」APP 或微信公众号 -> 一卡通服务 -> 立即挂失；
2. 拨打校园卡 24 小时语音挂失热线 010-88886600；
3. 前往食堂或宿舍楼大厅的圈存机凭学号与查询密码自助挂失。

# 补办费用与领取地点
挂失后如确认无法找回，请携带本人有效身份证或学生证前往「师生服务大厅 1 楼 3 号卡务窗口」办理补卡。补卡工本费为 15 元/张（支持微信/支付宝缴费），现场即时制卡领取，原卡余额将在 5 分钟内自动转入新卡。

# 虚拟校园卡使用
补卡期间可直接在「智慧校园」小程序打开“校园付款码/门禁码”，正常用于食堂就餐、图书馆入馆和宿舍门禁通行。""",
            "active",
            "2026-01-01",
            "2028-12-31",
        ),
        (
            "doc_life_02",
            "kb_campus_life",
            "《学生宿舍报修、用电与校园网接入说明》",
            "md",
            """# 宿舍设施报修流程
宿舍内水电、空调、门锁、桌椅或网络端口故障，请在「后勤微服务」菜单提交线上报修单，填写楼栋号、房间号、故障描述并上传照片。普通报修承诺 24 小时内上门处理；紧急水电故障（如水管爆裂、跳闸断电）请直接拨打 24 小时后勤急修电话 010-88889911，维修师傅将在 30 分钟内响应。

# 宿舍电费充值与空调租赁
每间学生宿舍每学期享有基础免费用电补贴（本科生每人每月 8 度）。超额电费可通过智慧校园「生活缴费 -> 宿舍购电」在线充值，充值后 10 分钟内自动下发至房间电表，夜间 23:30 欠费不停电，次日早上 8:00 触发欠费断电提醒。

# 校园网与校外 VPN 连接
校内无线网 SSID 为 `Campus-5G` 和 `eduroam`，账号为学号/工号，初始密码为身份证后 6 位（含 X 大写）。校外访问图书馆知网、教务系统等内网资源，需下载官方 WebVPN 或客户端，登录统一身份认证账号即可免费接入。""",
            "active",
            "2026-01-01",
            "2027-12-31",
        ),
        (
            "doc_aid_01",
            "kb_campus_aid",
            "《国家奖学金、助学金评定及医保报销手册》",
            "md",
            """# 奖学金与助学金申请时间
国家奖学金（8000 元/年）、国家励志奖学金（5000 元/年）和国家助学金（分 2800/3500/4500 元三档）均于每年秋季学期 9 月下旬启动评审。学生需在「学工系统 -> 奖助评定」填写申请表并提交家庭经济困难认定材料，各学院公示 5 个工作日后上报学校审定，资金通常于 11 月底至 12 月中旬发放到绑定的一类银行卡中。

# 大学生医保报销流程
参加学校统一居民医保的在校生，在定点医院门诊或住院治疗后：
- 校医院门诊：持医保电子凭证直接按 80% 比例实时结算；
- 校外三甲医院转诊门诊或急诊：保留发票原件、费用明细清单、病历及转诊单，每周二、四下午至校医院 203 室办理手工报销，审核通过后 15 个工作日内打款至学生银行卡。""",
            "active",
            "2026-02-01",
            "2027-06-30",
        ),
        (
            "doc_srv_01",
            "kb_service_order",
            "《售后服务、退换货及发票开具政策（2026版）》",
            "md",
            """# 7天无理由退换货与退款时效
实物商品自签收次日起 7 日内，在保持商品完好、配件及包装齐全的前提下支持 7 天无理由退换货。质量问题导致的退换货由平台承担往返运费（或赠送运费险）。
退货包裹签收质检通过后，退款将在 1-3 个工作日内原路退回至您的原支付账户（微信/支付宝/银行卡）。数字订阅类服务在开通 72 小时内且 API 调用量低于 100 次时可申请全额退款。

# 电子发票与增值税专用发票开具
订单完成支付后，可在「控制台 -> 费用中心 -> 发票管理」自助申请开具电子普通发票或数电增值税专用发票，系统将在 10 分钟内自动发送至您的预留邮箱。如需重开或修改抬头，请确认开票时间在 30 天内并联系售后客服冲红重开。""",
            "active",
            "2026-01-01",
            "2027-12-31",
        ),
        (
            "doc_srv_02",
            "kb_service_product",
            "《智汇云 SaaS 套餐权益与 API 接入开发指南》",
            "md",
            """# 套餐版本与计费说明
平台提供三个版本：
- 免费体验版（0元/月）：含 1 个知识库、50 篇文档上限、每日 200 次问答额度；
- 专业团队版（399元/月）：含 10 个知识库、2000 篇文档、无限次问答、人工坐席工单与多渠道 Webhook；
- 企业私有化版（按需报价）：支持本地 Docker/K8s 离线部署、私有大模型接入（vLLM/Ollama）、SSO 单点登录与专属 SLA 99.95% 保障。

# API Key 申请与常见错误码排查
在「开发者中心 -> API 密钥」点击生成 `sk-` 开头的密钥，请求 Header 传入 `Authorization: Bearer <API_KEY>`。
常见错误码说明：
- `401 Unauthorized`：API Key 无效或已过期，请重新生成并检查是否有多余空格；
- `429 Too Many Requests`：触发频率限制（默认专业版 60 QPM），请启用指数退避重试或联系技术支持提额；
- `503 Service Unavailable`：上游推理节点临时波动，建议 3 秒后重试。""",
            "active",
            "2026-01-01",
            "2028-12-31",
        ),
    ]

    for doc_id, kb_id, title, ftype, content, status, eff, exp in docs:
        chunks = chunk_text(content)
        cur.execute(
            """
            INSERT INTO documents(id, kb_id, title, file_type, content, status, effective_date, expire_date, chunk_count, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (doc_id, kb_id, title, ftype, content, status, eff, exp, len(chunks), now_iso(-8)),
        )
        for idx, (heading, c_text) in enumerate(chunks):
            cur.execute(
                """
                INSERT INTO document_chunks(id, doc_id, kb_id, chunk_index, heading, content, char_count, enabled, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (f"{doc_id}_c{idx}", doc_id, kb_id, idx, heading, c_text, len(c_text), now_iso(-8)),
            )

    # 4. Standard FAQ Items
    faqs = [
        (
            "faq_c1",
            "kb_campus_edu",
            "campus",
            "成绩单和在读证明在哪里打印？",
            json.dumps(["怎么打成绩单", "中英文成绩单自助打印", "在读证明怎么开"], ensure_ascii=False),
            "中英文成绩单与在读证明均支持全天候自助办理：\n1. **线下自助打印**：携带身份证或校园卡前往「师生服务大厅一楼自助打印区」或「图书馆一楼大厅」自助终端，每学期前 5 份免费打印并自动套印教务处电子公章；\n2. **线上电子版**：登录「智慧校园 APP -> 证明中心」申请可信电子成绩单，3 分钟内生成带防伪二维码的 PDF 文件。",
            json.dumps(["教务", "证明打印"], ensure_ascii=False),
            42,
        ),
        (
            "faq_c2",
            "kb_campus_life",
            "campus",
            "图书馆开放时间和座位预约规则是什么？",
            json.dumps(["图书馆几点关门", "怎么预约图书馆座位", "图书馆借书能借几天"], ensure_ascii=False),
            "**图书馆开放时间**：周一至周日 07:30 - 22:30（考试月延长至 23:00，每周三下午 14:00-17:00 闭馆内务整理）。\n**座位预约**：通过「图书馆微信公众号 -> 座位预约」提前一天 20:00 开放次日预约，预约后需在 30 分钟内到馆扫码签到，累计违约 3 次将暂停预约权限 7 天。\n**图书借阅**：本科生最多可借 15 册，借期 30 天，到期前可续借 1 次（延长 15 天）。",
            json.dumps(["图书馆", "预约"], ensure_ascii=False),
            35,
        ),
        (
            "faq_c3",
            "kb_campus_aid",
            "campus",
            "学生请假和销假怎么走流程？",
            json.dumps(["病假事假怎么请", "请假条在哪里提交", "请假超过三天谁审批"], ensure_ascii=False),
            "学生因病或因事请假统一通过「智慧校园 -> 学工服务 -> 学生请假」在线提交：\n- **3 天以内**：由本年级辅导员审批；\n- **4 至 7 天**：辅导员初审后报学院党委副书记审批；\n- **7 天以上**：需经学院审批并报学生工作处备案。\n病假需附校医院或二级以上医院证明；返校后须在 24 小时内线上点击「销假」并定位打卡。",
            json.dumps(["学工", "请假"], ensure_ascii=False),
            28,
        ),
        (
            "faq_s1",
            "kb_service_order",
            "service",
            "如何联系人工客服及人工服务时间是什么？",
            json.dumps(["人工客服电话", "在线人工几点上班", "转人工怎么操作"], ensure_ascii=False),
            "您可以通过以下方式联系人工客服：\n- **在线人工坐席**：工作日及周末 09:00 - 21:00，点击对话框右上角或回复下方的「转人工 / 提交工单」按钮即可快速对接；\n- **非工作时间**：提交留言工单后，专属客服将在次日 09:30 前优先响应并通过短信/邮件通知结果；\n- **企业 VIP 热线**：400-888-2026（专业版及企业版客户尊享）。",
            json.dumps(["人工服务", "工作时间"], ensure_ascii=False),
            51,
        ),
        (
            "faq_s2",
            "kb_service_product",
            "service",
            "账号忘记密码或触发安全锁定怎么办？",
            json.dumps(["登录不了", "密码错误被锁定", "如何重置管理员密码"], ensure_ascii=False),
            "如连续输错密码 5 次触发临时保护锁定，系统将在 **15 分钟后自动解锁**。您也可以直接点击登录页的「忘记密码」，通过绑定的手机号或企业邮箱接收验证码完成密码重置。若原绑定手机已停用，请提交「账号安全工单」并附企业营业执照或实名信息核验解绑。",
            json.dumps(["账号安全", "登录"], ensure_ascii=False),
            29,
        ),
    ]
    for fid, kb_id, scen, q, sq, ans, tags, hits in faqs:
        cur.execute(
            """
            INSERT INTO faq_items(id, kb_id, scenario, question, similar_questions, answer, tags, hit_count, enabled, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (fid, kb_id, scen, q, sq, ans, tags, hits, now_iso(-7)),
        )

    # 5. Seed Historical Analytics Messages & Feedbacks & Tickets so Dashboard looks alive immediately
    demo_sessions = [
        ("sess_demo_1", "转专业绩点要求咨询", "campus", "2026级新生-林同学", "active", -3),
        ("sess_demo_2", "校园卡遗失补办咨询", "campus", "张同学", "active", -2),
        ("sess_demo_3", "7天无理由退货与发票", "service", "星辰科技-陈经理", "active", -1),
        ("sess_demo_4", "困难补助进度查询（已转工单）", "campus", "李同学", "transferred", -1),
        ("sess_demo_5", "API 429 限流提额申请", "service", "研发团队-王工", "transferred", 0),
    ]
    for sid, title, scen, uname, st, d_off in demo_sessions:
        ts = now_iso(d_off)
        cur.execute(
            "INSERT INTO sessions(id, title, scenario, user_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (sid, title, scen, uname, st, ts, ts),
        )

    demo_msgs = [
        ("m1", "sess_demo_1", "campus", "user", "大一想转计算机专业，绩点要求多少？什么时候报名？", "", "[]", "[]", 0.0, "hit", 0, "local_rag", -3),
        ("m2", "sess_demo_1", "campus", "assistant", "根据《本科生转专业管理办法（2026修订版）》，申请转入计算机等热门学院一般要求第一学年 GPA 达到 3.2 及以上，且无必修课不及格及纪律处分记录。报名时间为每年春季学期第 4 周周一至周五，在教务系统线上提交。", "大一转计算机专业绩点要求与报名时间", json.dumps([{"source_type": "document", "title": "《本科生转专业管理办法（2026修订版）》", "section": "申请条件与基本要求", "score": 0.91}], ensure_ascii=False), json.dumps(["转专业考核方式是什么？", "降级转专业怎么认定学分？"], ensure_ascii=False), 0.91, "hit", 420, "local_rag", -3),
        ("m3", "sess_demo_2", "campus", "user", "校园卡丢了怎么挂失，补办要多少钱？", "", "[]", "[]", 0.0, "hit", 0, "local_rag", -2),
        ("m4", "sess_demo_2", "campus", "assistant", "您可通过「智慧校园」APP 立即挂失，或拨打 010-88886600 挂失。补办需携带身份证/学生证前往师生服务大厅 1 楼 3 号卡务窗口，工本费 15 元/张，原卡余额 5 分钟内自动转入新卡。", "校园卡挂失与补办费用", json.dumps([{"source_type": "document", "title": "《校园一卡通使用、挂失与补办指南》", "section": "补办费用与领取地点", "score": 0.94}], ensure_ascii=False), json.dumps(["补卡期间怎么进宿舍和吃饭？"], ensure_ascii=False), 0.94, "hit", 360, "local_rag", -2),
        ("m5", "sess_demo_3", "service", "user", "买完产品后怎么开增值税专用发票？", "", "[]", "[]", 0.0, "hit", 0, "local_rag", -1),
        ("m6", "sess_demo_3", "service", "assistant", "支付完成后，进入「控制台 -> 费用中心 -> 发票管理」即可自助申请开具数电增值税专用发票，10 分钟内自动发送至预留邮箱。", "开具增值税专用发票流程", json.dumps([{"source_type": "document", "title": "《售后服务、退换货及发票开具政策（2026版）》", "section": "电子发票与增值税专用发票开具", "score": 0.89}], ensure_ascii=False), json.dumps(["开票信息填错了可以重开吗？", "支持7天无理由退款吗？"], ensure_ascii=False), 0.89, "hit", 390, "local_rag", -1),
        ("m7", "sess_demo_4", "campus", "user", "我上个月提交的困难补助材料为什么现在还在学院审核中？", "", "[]", "[]", 0.0, "miss", 0, "local_rag", -1),
        ("m8", "sess_demo_4", "campus", "assistant", "抱歉，个人实时审批进度暂无法从公共知识库中直接查询，建议您点击下方提交「学生工作处」人工工单，辅导员老师将为您核实进度。", "困难补助个人审批进度查询", "[]", "[]", 0.14, "miss", 280, "local_rag", -1),
        ("m9", "sess_demo_5", "service", "user", "我们专业版账号调用 API 老是报 429，能帮我们把 QPM 提升到 300 吗？", "", "[]", "[]", 0.0, "hit", 0, "local_rag", 0),
        ("m10", "sess_demo_5", "service", "assistant", "错误码 `429 Too Many Requests` 表示触发了频率限制（专业版默认 60 QPM）。如需提升至 300 QPM，请提交技术支持工单由专属架构师评估开通。", "API 429 限流与提额", json.dumps([{"source_type": "document", "title": "《智汇云 SaaS 套餐权益与 API 接入开发指南》", "section": "API Key 申请与常见错误码排查", "score": 0.86}], ensure_ascii=False), json.dumps(["私有化部署如何报价？"], ensure_ascii=False), 0.86, "hit", 410, "local_rag", 0),
    ]
    for row in demo_msgs:
        cur.execute(
            """
            INSERT INTO messages(id, session_id, scenario, sender_type, content, rewritten_query, citations, suggestions, confidence, hit_status, latency_ms, engine_mode, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (*row[:-1], now_iso(row[-1])),
        )

    demo_feedbacks = [
        ("fb1", "m2", "sess_demo_1", "campus", "大一想转计算机专业，绩点要求多少？", "like", "", "非常清晰准确", -3),
        ("fb2", "m4", "sess_demo_2", "campus", "校园卡丢了怎么挂失，补办要多少钱？", "like", "", "", -2),
        ("fb3", "m6", "sess_demo_3", "service", "买完产品后怎么开增值税专用发票？", "like", "", "", -1),
        ("fb4", "m8", "sess_demo_4", "campus", "我上个月提交的困难补助材料为什么现在还在学院审核中？", "dislike", "需要人工", "希望能直接查到审核状态", -1),
    ]
    for row in demo_feedbacks:
        cur.execute(
            """
            INSERT INTO feedbacks(id, message_id, session_id, scenario, question, rating, reason_tag, comment, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (*row[:-1], now_iso(row[-1])),
        )

    demo_tickets = [
        (
            "tk_001",
            "TK-20261216-001",
            "sess_demo_4",
            "campus",
            "李同学（计算机学院2025级）",
            "138****4021",
            "学生工作处",
            "high",
            "open",
            "困难补助材料审核进度查询",
            "【AI自动摘要】学生于上月在学工系统提交困难补助认定材料，目前仍显示学院审核中，希望人工核实当前审批节点与预计发放时间。",
            "",
            0,
            -1,
        ),
        (
            "tk_002",
            "TK-20261217-002",
            "sess_demo_5",
            "service",
            "王工（星辰科技）",
            "wang@xingchen.example.com",
            "技术支持部",
            "high",
            "in_progress",
            "专业版 API QPM 配额提升至 300 申请",
            "【AI自动摘要】客户调用问答 API 频繁触发 429 限流，当前为专业团队版（默认 60 QPM），申请评估扩容至 300 QPM。",
            "您好王工，已收到您的提额申请，正在为您核验账户历史并发峰值，预计今日 17:00 前为您完成临时扩容配置。",
            0,
            0,
        ),
        (
            "tk_003",
            "TK-20261215-003",
            None,
            "campus",
            "赵同学",
            "zhao@campus.edu.cn",
            "教务处",
            "normal",
            "resolved",
            "海外交换生学分转换认定流程咨询",
            "咨询下学期赴海外合作高校交换一学期后，回国如何申请专业必修课学分转换。",
            "同学您好！交换生返校后请在开学第 2 周内携带境外高校官方成绩单原件及课程大纲，填写《本科生赴国（境）外交流学习学分认定申请表》，经所在学院专业负责人签字并交教务处学籍科审核备案即可完成学分转换。",
            0,
            -2,
        ),
    ]
    for row in demo_tickets:
        ts = now_iso(row[-1])
        cur.execute(
            """
            INSERT INTO tickets(id, ticket_no, session_id, scenario, user_name, contact, target_dept, priority, status, subject, summary, agent_reply, promoted_to_faq, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (*row[:-1], ts, ts),
        )

    conn.commit()


def _ensure_upgrades(conn: sqlite3.Connection) -> None:
    """Idempotent schema/seed upgrades for existing SQLite databases."""
    cur = conn.cursor()

    # Ensure answer_mode setting exists (default: hybrid) & upgrade legacy low threshold
    cur.execute("INSERT OR IGNORE INTO settings(key, value) VALUES ('answer_mode', 'hybrid')")
    cur.execute("UPDATE settings SET value = '0.45' WHERE key = 'score_threshold' AND value = '0.24'")
    cur.execute("INSERT OR IGNORE INTO settings(key, value) VALUES ('flask_secret_key', ?)", (secrets.token_hex(32),))

    # Idempotent column migrations for user ownership & unread reply notifications
    sess_cols = {r[1] for r in cur.execute("PRAGMA table_info(sessions)").fetchall()}
    if "user_id" not in sess_cols:
        cur.execute("ALTER TABLE sessions ADD COLUMN user_id TEXT DEFAULT 'user_student'")

    ticket_cols = {r[1] for r in cur.execute("PRAGMA table_info(tickets)").fetchall()}
    if "user_id" not in ticket_cols:
        cur.execute("ALTER TABLE tickets ADD COLUMN user_id TEXT DEFAULT 'user_student'")
    if "user_unread" not in ticket_cols:
        cur.execute("ALTER TABLE tickets ADD COLUMN user_unread INTEGER NOT NULL DEFAULT 0")
    if "user_followup" not in ticket_cols:
        cur.execute("ALTER TABLE tickets ADD COLUMN user_followup TEXT DEFAULT ''")

    # Seed default accounts (Admin + Campus Student + Enterprise Customer)
    default_users = [
        ("user_admin", "admin", "admin123", "系统管理员（人工坐席）", "admin", "综合运维与客服中心", "admin@smartqa.local"),
        ("user_student", "student", "123456", "林同学", "user", "计算机学院 2025级", "138****4021"),
        ("user_customer", "customer", "123456", "陈经理（星辰科技）", "user", "企业客户", "chen@xingchen.example.com"),
    ]
    for uid, uname, raw_pw, dname, role, dept, contact in default_users:
        exists = cur.execute("SELECT 1 FROM users WHERE username = ?", (uname,)).fetchone()
        if not exists:
            cur.execute(
                """
                INSERT INTO users(id, username, password_hash, display_name, role, department, contact, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (uid, uname, generate_password_hash(raw_pw), dname, role, dept, contact, now_iso(-5)),
            )

    # Link pre-seeded demo sessions & tickets nicely to demo accounts if not yet assigned
    cur.execute("UPDATE sessions SET user_id = 'user_student' WHERE id IN ('sess_demo_1', 'sess_demo_2', 'sess_demo_4') AND (user_id IS NULL OR user_id = '')")
    cur.execute("UPDATE sessions SET user_id = 'user_customer' WHERE id IN ('sess_demo_3', 'sess_demo_5') AND (user_id IS NULL OR user_id = '')")
    cur.execute("UPDATE tickets SET user_id = 'user_student' WHERE id IN ('tk_001', 'tk_003')")
    cur.execute("UPDATE tickets SET user_id = 'user_customer', user_unread = 1 WHERE id = 'tk_002' AND agent_reply != ''")
    cur.execute("UPDATE tickets SET user_unread = 1 WHERE id = 'tk_003' AND agent_reply != '' AND user_unread = 0")

    # Extra high-frequency Campus & Service documents
    extra_docs = [
        (
            "doc_edu_03",
            "kb_campus_edu",
            "《本科生课堂考勤、缺勤与学业预警管理办法》",
            "md",
            """# 课堂考勤与缺勤认定
学生应当按时参加教学计划规定的所有课堂教学、实验及实践环节。未事先办理请假手续而缺席者一律按**旷课（无故缺勤）**处理；迟到或早退超过 15 分钟者按旷课 1 学时计，累计迟到或早退 3 次折合旷课 1 学时。

# 缺勤累计取消考试资格规定
一门课程单学期内**无故缺勤（旷课）累计达到该课程总学时的 1/3 及以上**，或请假与缺勤合计超过总学时 1/2 者，任课教师有权**取消其期末考试资格**，该门课程成绩记为 0 分（标注“取消资格”），须按规定缴费重修。

# 因故缺勤如何补办请假与申诉
1. **突发疾病/急事未提前请假**：须在返校或事发后 **3 个工作日内** 通过「智慧校园 -> 学工服务 -> 学生请假」提交补假申请，并附上校医院/二级以上医院诊断证明或辅导员情况说明，审批通过后将电子假条转发任课教师消记缺勤；
2. **线上签到漏签/误记旷课**：请于课后 48 小时内直接联系任课教师核实课堂出勤记录（如随堂作业、座位拍照记录）申请修改考勤。

# 旷课纪律处分与学业预警
单学期累计旷课达 10-19 学时者给予学院通报批评及学业预警；累计达 20-29 学时者给予警告处分；累计达 30 学时及以上者视情节给予严重警告、记过乃至留校察看处分。""",
            "active",
            "2026-01-01",
            "2028-12-31",
        ),
        (
            "doc_srv_03",
            "kb_service_order",
            "《物流配送、订单取消与会员自动续费说明》",
            "md",
            """# 发货时效与物流查询
现货商品付款后通常在 24-48 小时内发出（大促期间不超过 72 小时），您可在「我的订单 -> 查看物流」实时追踪快递单号。若物流轨迹超过 72 小时未更新，可联系客服申请快递加急核查或赔付。

# 订单取消与修改收货地址
商品未出库打包前，可在订单详情页直接点击「取消订单」或「修改地址」，取消后款项将原路极速退回；若订单已发货无法拦截，可在收到快递后直接拒收或申请 7 天无理由退货。

# 会员自动续费管理
如需关闭连续包月/包年自动续费，请在下一个扣费周期前 24 小时前往「账号中心 -> 订阅管理 -> 关闭自动续费」，或在微信支付/支付宝的“免密支付与自动扣款”中解除签约，关闭后不影响当期剩余会员权益。""",
            "active",
            "2026-01-01",
            "2028-12-31",
        ),
    ]

    for doc_id, kb_id, title, ftype, content, status, eff, exp in extra_docs:
        exists = cur.execute("SELECT 1 FROM documents WHERE id = ?", (doc_id,)).fetchone()
        kb_ok = cur.execute("SELECT 1 FROM knowledge_bases WHERE id = ?", (kb_id,)).fetchone()
        if not exists and kb_ok:
            chunks = chunk_text(content)
            cur.execute(
                """
                INSERT INTO documents(id, kb_id, title, file_type, content, status, effective_date, expire_date, chunk_count, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (doc_id, kb_id, title, ftype, content, status, eff, exp, len(chunks), now_iso(-1)),
            )
            for idx, (heading, c_text) in enumerate(chunks):
                cur.execute(
                    """
                    INSERT INTO document_chunks(id, doc_id, kb_id, chunk_index, heading, content, char_count, enabled, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
                    """,
                    (f"{doc_id}_c{idx}", doc_id, kb_id, idx, heading, c_text, len(c_text), now_iso(-1)),
                )

    extra_faqs = [
        (
            "faq_c4",
            "kb_campus_edu",
            "campus",
            "上课缺勤、旷课或忘记签到怎么办？",
            json.dumps(
                ["上课缺勤会怎样", "旷课几次取消考试资格", "没去上课怎么补请假", "翘课逃课有什么处分", "忘记课堂签到被记缺勤"],
                ensure_ascii=False,
            ),
            "关于**上课缺勤 / 旷课**的核心处理规则如下：\n1. **取消考试资格红线**：单门课程一学期内无故缺勤（旷课）累计达到总学时的 **1/3 及以上**，任课教师有权取消期末考试资格，需重修；\n2. **病/事假补办流程**：因突发情况未能提前请假的，须在 **3 个工作日内** 通过「智慧校园 -> 学生请假」提交医院证明或情况说明补办假条，审批后出示给任课教师消记缺勤；\n3. **漏签/误记申诉**：若实际到课但忘记签到，请在 **48 小时内** 联系任课教师说明并核实出勤记录；\n4. **平时分与处分**：单次无故缺勤会扣除相应平时考勤分；全学期累计旷课达 10 学时起触发学业预警，达 20 学时以上将按校规给予警告等纪律处分。",
            json.dumps(["教务", "考勤", "缺勤"], ensure_ascii=False),
            31,
        ),
        (
            "faq_s3",
            "kb_service_order",
            "service",
            "如何取消订单、修改收货地址或关闭自动续费？",
            json.dumps(["怎么取消订单", "下单填错地址怎么改", "怎么关闭会员自动扣费", "快递多久发货"], ensure_ascii=False),
            "- **未发货订单**：直接在「我的订单」点击**取消订单**（原路秒退）或**修改收货地址**；\n- **已发货订单**：可联系人工坐席尝试物流拦截，或待快递送达时直接拒收；\n- **关闭自动续费**：在「账号中心 -> 订阅管理」或微信/支付宝的“自动扣款”中随时解约，解约后当期会员仍可正常使用至到期日。",
            json.dumps(["订单", "物流", "续费"], ensure_ascii=False),
            24,
        ),
    ]

    for fid, kb_id, scen, q, sq, ans, tags, hits in extra_faqs:
        exists = cur.execute("SELECT 1 FROM faq_items WHERE id = ?", (fid,)).fetchone()
        kb_ok = cur.execute("SELECT 1 FROM knowledge_bases WHERE id = ?", (kb_id,)).fetchone()
        if not exists and kb_ok:
            cur.execute(
                """
                INSERT INTO faq_items(id, kb_id, scenario, question, similar_questions, answer, tags, hit_count, enabled, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (fid, kb_id, scen, q, sq, ans, tags, hits, now_iso(-1)),
            )

    conn.commit()
