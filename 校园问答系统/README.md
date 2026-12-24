# 校园问答系统（SmartQA Hub — 双场景智能客服与校园问答平台）

需求依据：[需求分析文档](docs/需求分析文档.md)。技术栈：Python 3（Flask）+ SQLite + 原生 HTML/CSS/JavaScript，同时兼容任意 OpenAI 协议大模型（智谱 GLM-4-Flash / DeepSeek / 通义千问 / OpenAI / 本地 Ollama）。

## 目录结构（对齐 `业务系统/` 规范）

```text
校园问答系统/
├── docs/          # 需求分析文档
├── public/        # 前端页面与交互资源（index.html / styles.css / app.js）
├── src/           # 后端源码（server.py / database.py / doc_parser.py / rag_engine.py）
├── test/          # 端到端集成测试（test_e2e.py，使用独立临时数据库）
├── scripts/       # Windows 一键启动脚本（start_windows.bat）
├── app.py         # 根目录启动入口
├── requirements.txt
└── .gitignore     # 忽略本地 data/ 数据库与密钥配置，禁止提交隐私数据
```

## 本地启动

1. 安装依赖（Python 3.10+）：

```sh
pip install -r requirements.txt
```

2. 启动服务：

```sh
python app.py
```

Windows 也可直接双击 `scripts/start_windows.bat` 自动启动并打开浏览器。启动后访问：**http://127.0.0.1:5050**。

> 数据库自动生成在本地 `data/smartqa.db`（已加入 `.gitignore`，不会提交 API Key 或个人运行数据）。

## 预置体验账号

- **管理员 / 人工坐席**：`admin` / `admin123`（可见全部 5 大模块：智能问答、人工坐席工单、知识库与 FAQ、运营数据看板、模型与系统配置）
- **学生用户**：`student` / `123456`（仅见智能问答与「我的工单与回信」）
- **企业客服用户**：`customer` / `123456`（默认进入通用智能客服场景）
- 登录页支持随时注册新普通用户账号。

## 当前实现

- **双场景智能问答**：支持「高校校园问答」与「通用智能客服」一键切换，提供 SSE 流式输出、多轮上下文追问、引用来源溯源、追问推荐、点赞/点踩反馈及 Prompt 注入安全护栏。
- **双问答策略模式**：支持「混合增强模式」（库内精准溯源 + 库外调用大模型/通用兜底）与「严格知识库模式」（零幻觉拒答）。
- **知识库与文档管理**：支持分域知识库、`.md / .txt / .csv / .docx` 解析自动分块、切片预览、文档有效期管理、标准 FAQ 问答对与在线召回测试台。
- **账号鉴权与工单回信闭环**：区分普通用户与管理员权限；普通用户提交人工工单后，管理员在坐席工作台处理并保存回信，原用户登录账号即可收到红色「新回信」未读提醒、查看回信并支持继续追问；管理员可将优质解答一键沉淀为 FAQ。
- **大模型热配置**：默认内置本地混合 RAG 引擎离线可用，管理员可在「模型与系统配置」一键填入智谱 `glm-4-flash`、DeepSeek、通义千问、OpenAI 或本地 Ollama 实时切换。

## 自动化验证

在 `校园问答系统/` 目录执行：

```sh
python test/test_e2e.py
```

测试使用独立临时 SQLite 数据库，覆盖登录/注册、RBAC 权限隔离、双场景 RAG 流式问答、混合兜底与安全护栏、用户工单↔管理员回信↔未读提醒闭环以及 `.docx` 上传切片解析。
