# X WorthRead（X 长文避雷评分插件 + 公开好文榜）MVP 规格书

> **版本**：v1.1（2026-12-04，新增毒点扣分项 / 逻辑诚实度 / 行动级判定，见第四节）· v1.0（2026-12-03）
> **项目目录**：`x-worth-read/`
> **产品定位**：极简开源 + `@KeoKeoZ` X 涨粉免费小工具（按可上架 Chrome Web Store 的干净架构设计）
> **明确不做（MVP 严禁加戏）**：用户账号登录系统、Stripe 付费墙/订阅、播客 TTS、全文长摘要重写。

---

## 一、目录结构（Monorepo）

```text
x-worth-read/
├── README.md
├── SPEC.md
├── .gitignore                 # 必须忽略 .env* / node_modules / .next / *.db / dist
├── extension/                 # Chrome Manifest V3 插件（兼容 Chrome & Ego Browser）
│   ├── manifest.json
│   ├── src/
│   │   ├── content.ts         # 信息流识别 + 初筛徽章 + 悬浮避雷卡注入（Shadow DOM 隔离样式）
│   │   ├── background.ts      # 代理与后端通信、本地缓存与历史旧键清理（redirect: error）
│   │   ├── card-image.ts      # 本地 Canvas 渲染「一键复制评分图卡 PNG」
│   │   ├── popup.html / ts    # 快捷设置：后端地址、关注/屏蔽主题标签（无任何管理员密钥）
│   │   └── types.ts
│   └── ...
└── web/                       # Next.js App Router（后端 API + 公开「X 好文榜」网页）
    ├── src/app/
    │   ├── page.tsx           # 公开「X 好文榜」首页（S/A 高分长文筛选 + 在线贴链接测评分 + 插件/关注引导）
    │   ├── api/rate/route.ts          # POST 触发单篇深度评级（含缓存、并发合并、限流）
    │   ├── api/ratings/batch/route.ts # POST 批量查已缓存评级（免限额、供信息流秒出等级）
    │   └── api/leaderboard/route.ts   # GET 公开好文榜查询
    ├── src/lib/
    │   ├── fxtwitter.ts       # 免费 FxTwitter API 拉取 X 长文（X Article）正文与精确指标（非 X Article 直接 422 拒绝）
    │   ├── replies.ts         # 可插拔评论抓取接口（优先 twitterapi.io，无 Key 时优雅降级为空数组）
    │   ├── layer1.ts          # 确定性互动指标计算 + 中英文水评/互吹过滤正则
    │   ├── vertex.ts          # Vertex AI gemini-4-hydrogen (thinkingLevel=LOW) 评分引擎 + 重试
    │   ├── db.ts              # 数据持久层（支持 Postgres 生产 + 本地 SQLite/文件开发零配置跑通）
    │   └── ratelimit.ts       # 可信代理规范化 IP 每日 5 次限额 + 全局硬上限 + 后端 OWNER_BYPASS_TOKEN 放行（生产必须配 TRUSTED_PROXY_HEADER，否则 fail-closed）
    └── .env.example
```

---

## 二、核心功能契约

### 1. Chrome 插件（`extension/`，Manifest V3）
1. **零风控铁律**：
   - 严禁在前端主动请求 X 内部 GraphQL、严禁自动翻页/爬评论、严禁读取或外传用户 X Cookie；
   - 仅从页面 DOM 读取 `tweet_id`（严格匹配 `/^\d{15,22}$/`）及卡片上已渲染的公开互动数字。
2. **两阶段递进交互（仅支持 X 长文 / X Article，普通推文与蓝 V 长贴不参与评级）**：
   - **阶段 1（信息流零 X 请求）**：
     - 仅识别主帖自身为 X Article 的卡片与阅读页（自动排除蓝 V 长贴、带 `Show more` 按钮的普通长贴，以及仅引用了 X Article 的普通推文）；
     - 纯本地读取卡片可见赞/藏/评数字显示轻量初筛签（如高藏赞比）；
     - 仅处理**当前实际可见于视口**的卡片（排除屏幕外、零尺寸、`hidden` / `aria-hidden` / `display:none` / `visibility:hidden` / `opacity:0` 及祖先隐藏的节点），滚动 / IntersectionObserver 防抖触发即时收录；
     - 批量防抖调用后端 `POST /api/ratings/batch`（仅传 `tweet_ids[]`），若服务端缓存已有评级，直接亮出 `S / A / B / C` 等级徽章；**启用 BYOK 本地 Key 时跳过该查询**（内容脚本发送前向后台复核 BYOK 状态，后台再兜底拦截）；
     - 卡片挂载克制按钮 `避雷评级`（避免遮挡 X 原生按钮）。
   - **阶段 2（点击按钮 / 详情页触发深度评级）**：
     - 点击 `避雷评级` 调用后端 `POST /api/rate`，等待期间显示轻量 Loading；
     - 返回后通过 **Shadow DOM** 渲染极简 **120 字悬浮避雷评分卡**（3 秒定去留）：
       - 综合等级徽章 + **行动级判定**（v1.1：`S 值得收藏精读` / `A 值得看，抓核心` / `B 扫完结论划走` / `C 直接跳过，省下时间`）+ 总分与三项分条（正文 45 / 评论 35 / 互动 20）+ 预计精读分钟数；
       - **毒点扣分警示条**（v1.1，仅 `penalties.length > 0` 时显示，见第四节）；
       - `定性`（<=45 字犀利判词）
       - `评论风向`（<=45 字去水后真实讨论/打假预警；评论稀疏时如实标注）
       - `干货/读法`（<=45 字唯一干货点或跳读省时建议）
       - 主题标签（若命中用户屏蔽标签或不在关注标签中，显示轻量灰标「非关注领域」）。
3. **涨粉核心钩子 —— 一键复制评分图卡 PNG**：
   - 评分卡底部内置 `复制图卡` 按钮，纯前端 Canvas 生成 2x 清晰 PNG（含等级、标题/作者、三句核心判词与极克制的底栏署名 `X WorthRead · Powered by @KeoKeoZ`），一键写入系统剪贴板（失败时自动回退为下载 PNG），方便发评论区或晒推引流。
4. **Popup 轻量设置页**：
   - 后端 API Base URL（默认本地 `http://localhost:3000`，仅允许生产 `https://` 或开发回环 `http://localhost` / `http://127.0.0.1`）；
   - 关注/屏蔽主题标签（存在 `chrome.storage.sync`）；
   - 不在扩展侧存储任何管理员/Owner 令牌（本人无限调用仅在后端显式鉴权入口使用 `x-owner-token`，杜绝浏览器同步存储与内容脚本泄露面）。

### 2. 后端抓取、评分与防骗契约（`web/`）
1. **混合双源抓取**：
   - **正文与指标**：请求 `https://api.fxtwitter.com/i/status/{tweet_id}`（支持配置 `HTTP_PROXY` / `HTTPS_PROXY` 方便本地代理联调）：
     - 仅当主帖存在 `tweet.article`（非空正文 `blocks` / `title` / `preview_text`）时视为 X Article，拼接所有文本块作为正文并取 `tweet.article.title`；
     - 普通推文、蓝 V 长贴及仅引用了 X Article 的推文一律直接返回 HTTP `422`（`NOT_LONG_FORM`，「仅支持 X 长文（X Article），普通推文与长贴不参与避雷评级」），0 次调用评论源、0 次调用模型、不写缓存不入榜，并退还单 IP / 全站评级额度（保留防探测计数防刷）。
   - **评论区（可插拔 `RepliesProvider`）**：
     - 实现 `twitterapi.io` provider（配置 `TWITTERAPI_IO_KEY` 时抓取前 20 条热门/高相关回复）；
     - **未配置 `TWITTERAPI_IO_KEY` 或评论源超时失败时，绝不报错中断**：优雅降级为 `top_replies_sample = []`，在结果中标记 `replies_source: "unavailable"`，模型按中性保守分处理并如实说明。
2. **Layer 1 确定性代码计算（绝不依赖 LLM 做算术）**：
   - 计算 `bookmark_to_like_ratio`、`engagement_rate_pct`、`reply_to_like_ratio`、`estimated_read_mins = max(1, Math.round(charLen / 550))`；
   - **水评/互吹过滤**：剔除作者自回及低信息量水评（包括 `666/牛/赞/收藏了/mark/码住/持续关注/我也要学/收藏四连/非常有帮助/感谢分享/求资料/求回关/great post/bookmarked` 及去除 `@mention` 后 `<=4` 字回复），统计 `water_reply_count` 与 `substantive_reply_count` 传给模型参考；
   - **后端强校验防越界**：收到模型 JSON 后，强制将 `content_45` 钳位 `[0,45]`、`replies_35` 钳位 `[0,35]`、`metrics_20` 钳位 `[0,20]`，后端重算 `total_score = clamp(content_45 + replies_35 + metrics_20 + penalty_total, 0, 100)`（v1.1 起含毒点扣分，见第四节），并严格按阈值定级：`S >= 85`、`A 75–84`、`B 60–74`、`C < 60`。
3. **推理引擎（已 6/6 实测验证的 Vertex AI `gemini-4-hydrogen` `LOW`）**：
   - 端点：`https://aiplatform.googleapis.com/v1/projects/${GCP_PROJECT_ID}/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent`（通过请求头 `x-goog-api-key: ${VERTEX_API_KEY}` 鉴权，禁止放在 URL 查询参数中，所有外部上游请求禁用自动重定向 `redirect: "error"`）
   - 配置：`temperature: 0.2`、`responseMimeType: "application/json"`、`thinkingConfig: { thinkingLevel: "LOW" }`
   - 截断策略：超过 `6000` 字的正文按 `head 3000 + mid 1500 + tail 1500` 截断送入，控制单篇成本约 `$0.014`（6000 字内全文送入）。
   - **生产级已验证 System Prompt（必须原样保留防老好人核心条款）**：
     - 严禁当「老好人」：高收藏、长字数、多回复 ≠ 高质量，必须揪出标题党、标题承诺正文未兑现、二手整理、清单凑字、灰区风险、互粉水评与求回关；
     - 严禁误杀小众硬核神文（低曝光/低总赞但一手参数/账单/脚本扎实照给 S）；
     - 深度商业复盘/思考长文不强求代码脚本，按真实营收数据与洞察密度给 A/S；
     - 无评论或少于 3 条评论时，评论分给 24–28 中性保守分并如实写「样本评论稀疏/未展开」，严禁编造评论！
   - **并发合并 + 429 退避保护**：
     - 同一 `tweet_id` 正在评级时，并发请求复用同一个 in-flight Promise（防双倍扣费）；
     - 遇 Vertex AI `HTTP 429 / 503` 自动退避重试（最多 2 次，间隔 2s / 5s），仍失败返回友好状态码 `503` 提示稍后重试。
     - 超时预算（`/api/rate` `maxDuration = 60`）：模型步骤（含重试）总上限 `38s`，且不超过单次请求 `50s` 总预算扣除 FxTwitter（≤18s）与评论源（≤10s）已用时间后的剩余；剩余不足 3s 直接不调模型。模型超时一律归类为 `503 MODEL_UNAVAILABLE` 并退还本次 IP / 全站评级额度，不会落成 500 或被 Vercel 504 强杀。
4. **缓存与极简防刷**：
   - 已评结果持久化至数据库（缓存 TTL 默认 `24h`，相同 `tweet_id` 直接秒回，不消耗任何配额与额度）；
   - 免费用户触发**未命中缓存的新评**按**可信代理规范化 IP**每日限额 **`5` 篇**（不采信客户端自报设备 ID），并叠加**全站全局日配额上限**与**不可退还的上游调用硬上限**，在调用任何付费上游前经数据库事务原子预占（且先走免费 FxTwitter 确认长文资格后再调付费评论源与 Vertex AI）；缓存命中完全免费不计次；
   - 请求头 `x-owner-token` 经 SHA-256 定长摘要 `timingSafeEqual` 匹配 `process.env.OWNER_BYPASS_TOKEN` 时跳过每日限额（仅用于服务端/直连工具调用，不进扩展存储）。
5. **公开「X 好文榜」首页（`/`）**：
   - 清爽极简风，按主题标签/等级筛选展示已沉淀的 `S`、`A` 级长文（也可切「避雷区」看典型 `B/C` 反面教材，极有传播性！）；
   - 顶部支持「贴任意 X 长文链接，立刻测值不值得读」（复用 `POST /api/rate`），底部与顶栏挂插件安装指引和 `@KeoKeoZ` 关注入口。

---

## 三、安全红线与验收标准

1. **零凭据泄露**：
   - `VERTEX_API_KEY`、`TWITTERAPI_IO_KEY`、`OWNER_BYPASS_TOKEN` 仅通过 `web/.env.local`（本地）或环境变量注入，严禁硬编码或提交至仓库；前端 `extension/` 绝不出现任何服务端密钥。
   - 输入严格校验：`tweet_id` 仅允许纯数字 `/^\d{15,22}$/`，URL 解析仅允许 `x.com` / `twitter.com` 主机名，防 SSRF。
   - `CORS` 仅放行显式配置的源（Chrome extension origin + 同源 web），不无脑配 `*` 配合凭据。
2. **本地验收要求（完成后回报必须附证据）**：
   - 全套单元测试通过（Layer 1 算分/水评过滤/分数钳位/URL 解析/限流逻辑）；
   - `extension/` 构建产物可直接通过 Chrome / Ego Browser「加载已解压的扩展程序」加载，无控制台报错；
   - `web/` 本地启动（`npm run build` 通过 + `next dev` / `next start` 跑通），通过本地 `web/.env.local` 注入模型 API Key（不提交、不打印明文）完成至少 **2 篇真实 X Article 的端到端联调**（FxTwitter → Vertex AI / Gemini → 落库缓存 → 好文榜页面渲染正常），附浏览器真实截图与单测日志；
   - **绝不擅自推送 GitHub 或部署上线**，本地验收完直接回报，由总管安排 `安全检查` 审计后呈交 K哥拍板。

---

## 四、v1.1 迭代：毒点扣分项 + 逻辑诚实度 + 行动级判定

> 唯一实现：`web/src/shared/scoring.ts`（纯函数 + 常量、零依赖）。Web 后端经 `layer1.ts` / `vertex.ts` / `db.ts` 引用，扩展经 esbuild 以 `../../web/src/shared/scoring` 打包，BYOK 本地评分、悬浮卡、Popup、PNG 图卡全部复用，杜绝两份逻辑漂移。产品护城河不变：公共缓存 + 公开好文榜 + 评论区去水；**不**把个人画像揉进公共总分。

### 1. 模型输出新增可选字段 `penalties`

```json
"penalties": [{"type": "ai_fluff" | "clickbait_anxiety" | "soft_ad", "label": "短标签(<=8字)", "points": -8, "reason": "具体依据(<=24字)"}]
```

无毒点输出 `[]`，最多 3 项。字段缺失或整体非法时按 `[]` 处理（不会让一条其它字段合法的评分失效）；必填字段缺失仍按 v1.0 规则 `502 MODEL_INVALID_OUTPUT` 拒绝且退还额度。

### 2. 确定性钳位规则（`normalizePenalties`，模型输出 / 读库 / 扩展缓存三处共用，幂等）

| 规则 | 处理 |
| --- | --- |
| type 不在 `ai_fluff` / `clickbait_anxiety` / `soft_ad` 内（含大小写不符、`__proto__` 等） | 丢弃 |
| points 非 number 或非有限数（含数字字符串 `"-8"`、`NaN`、`Infinity`、`null`） | 丢弃 |
| label / reason 缺失或去控制字符后为空 | 丢弃 |
| points 为正数 | **按绝对值取负**（模型把「扣 8 分」写成 `8` 时语义无歧义，丢弃会损失信号） |
| points 小数 | 四舍五入取整；结果为 0（含 `-0`、`-0.4`）丢弃 |
| 单项上限 | `ai_fluff [-15,0]`、`clickbait_anxiety [-10,0]`、`soft_ad [-15,0]` |
| label / reason | 去 C0/C1 控制字符、零宽字符、Bidi 覆写符，折叠空白，按 Unicode 码点截断到 8 / 24 字（不切开 emoji） |
| 同类型重复 | 每类只保留扣分最重的一条（同分保留先出现者） |
| 数量 | 最多 3 条，按扣分从重到轻输出；超长数组只检查前 32 项（防 CPU 放大） |

### 3. 总分与等级（`computeScore`，绝不信任 LLM 算术）

```
raw_total     = clamp(content_45,0,45) + clamp(replies_35,0,35) + clamp(metrics_20,0,20)
penalty_total = clamp(sum(points), -30, 0)
total_score   = clamp(raw_total + penalty_total, 0, 100)
grade         = S >= 85 | A 75–84 | B 60–74 | C < 60
```

模型给出的 `total_score` / `grade` / 任何 penalty 合计一律丢弃重算。持久化守卫与公开读取守卫（`isScoreConsistent`）要求 `total_score` 与 `grade` 与上述重算结果一致且 `raw_total > 0`，被篡改的总分不会入库或上榜。

### 4. Prompt 补强（Vertex 与 BYOK 同一份正文 `buildScoringSystemPrompt`）

- 正文 0–45 纳入**逻辑与诚实度**：主动声明适用前提、数据边界与局限性的作者（含非技术类商业/营销/方法论实操复盘）同档给高分；明显幸存者偏差、强行归因、以偏概全扣分；
- 纯洗稿 / 水文 / 硬广时 `unique_value` 直接写「无实质内容，直接跳过」，严禁硬挤干货挽尊；
- 说明 `penalties` 的三种类型、单项上限与输出格式；保留 v1.0 防老好人核心条款。当前未启用 `responseSchema`（与 v1.0 一致，仅 `responseMimeType: application/json`），故无 schema 需同步。

### 5. 行动级判定文案（`ACTION_LABELS`）

| 等级 | 文案 |
| --- | --- |
| S | 值得收藏精读 |
| A | 值得看，抓核心 |
| B | 扫完结论划走 |
| C | 直接跳过，省下时间 |

用于 Web 好文榜卡片、插件悬浮避雷卡、Popup 队列摘要、2x 导出 PNG 图卡；信息流小徽章与好文榜筛选 Tab 空间有限，继续用短标签（`GRADE_SHORT_LABELS`：必读 / 值得读 / 扫一眼 / 偏水）。

### 6. 展示

- `penalties.length > 0` 时显示克制警示条：`毒点扣分 -12：软广钩子(-8) · AI注水(-4)`（`formatPenaltySummary`）；PNG 图卡副标题追加 `毒点 -12`；
- 无毒点时**不显示**任何毒点标记：v1.0 旧缓存从未做过毒点评估，显示「0 毒点」会冒充已检测；
- Canvas 图卡：`computeRatingCardLayout` 纯函数先按字形宽度缓存测量并换行（警示条最多 4 行、标题 2 行、判词各 3 行，超出省略号），再由各区块高度累加得出画布高度，单测断言区块零重叠、不越出卡片；
- 全部前端保持 0 处 `innerHTML`（纯 DOM API / `textContent`），React 端无 `dangerouslySetInnerHTML`。

### 7. 数据兼容策略（Neon Postgres + 本地 SQLite）

- 新增**可空**列 `ratings.penalties_json TEXT`（只存毒点数组，`penalty_total` 始终由其派生，不落库避免冗余不一致）：
  - Postgres：`PG_SCHEMA_SQL` 中 `ALTER TABLE ratings ADD COLUMN IF NOT EXISTS penalties_json TEXT;`（幂等，无默认值改写、无锁表重写）；
  - SQLite：先 `PRAGMA table_info(ratings)` 查列，缺列才 `ALTER TABLE ... ADD COLUMN penalties_json TEXT`；
- 读取：`NULL` / 缺列（迁移前 `SELECT *`）→ `penalties: []`、`penalty_total: 0`；有值时再走一遍 `normalizePenalties`（被篡改的 JSON 结构无法注入非法毒点），JSON 语法损坏 → 该行不被公开服务；
- 写入：永远写合法 JSON 数组（无毒点写 `"[]"`，与旧行 `NULL` 可区分）；
- **旧记录不重算总分/等级**：旧行无毒点，`computeScore` 结果与 v1.0 完全一致，历史榜单零突变；
- 回滚安全：旧版本代码 `SELECT *` 忽略新列、INSERT 不写该列（可空）；
- API（`/api/rate`、`/api/ratings/batch`、`/api/leaderboard`）响应的 `RatingRecord` 均带 `penalties` 与 `penalty_total`；扩展 `validateRatingRecord` 对旧后端 / 旧本地队列缓存回退为 `[]` / `0`，并在本地重新钳位、重新派生 `penalty_total`（不信任上游传值）。

### 8. 好文榜读取热点

`PostgresStorage.listLeaderboard` 增加进程内快照（默认 15s，`LEADERBOARD_CACHE_TTL_MS` 可调，`0` 关闭）：同 TTL 内所有榜单请求只打一次 Neon 全表查询 + JSON 解析，并发未命中单飞合并，本实例 `saveRating` 后立即失效；过期过滤仍在每次请求按 `nowIso` 重新执行。跨实例新评分最多延迟一个 TTL 上榜。
