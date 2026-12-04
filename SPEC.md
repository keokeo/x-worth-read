# X WorthRead（X 长文避雷评分插件 + 公开好文榜）MVP 规格书

> **版本**：v1.2（2026-12-05，100% 纯正文评分，去掉评论区与互动比值两个维度，见第五节）· v1.1（2026-12-04，新增毒点扣分项 / 逻辑诚实度 / 行动级判定，见第四节）· v1.0（2026-12-03）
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
    │   ├── layer1.ts          # 确定性互动指标计算 + 模型输出校验 / 持久化守卫
    │   ├── wire.ts            # API 出口序列化（补 v1.1 插件兼容字段，见第五节）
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
     - 纯本地读取卡片可见赞/藏数字，仅用于 Popup 待评队列展示（v1.2 起不再显示「高藏赞比」等互动比值初筛签，不参与评分）；
     - 仅处理**当前实际可见于视口**的卡片（排除屏幕外、零尺寸、`hidden` / `aria-hidden` / `display:none` / `visibility:hidden` / `opacity:0` 及祖先隐藏的节点），滚动 / IntersectionObserver 防抖触发即时收录；
     - 批量防抖调用后端 `POST /api/ratings/batch`（仅传 `tweet_ids[]`），若服务端缓存已有评级，直接亮出 `S / A / B / C` 等级徽章；**启用 BYOK 本地 Key 时跳过该查询**（内容脚本发送前向后台复核 BYOK 状态，后台再兜底拦截）；
     - 卡片挂载克制按钮 `避雷评级`（避免遮挡 X 原生按钮）。
   - **阶段 2（点击按钮 / 详情页触发深度评级）**：
     - 点击 `避雷评级` 调用后端 `POST /api/rate`，等待期间显示轻量 Loading；
     - 返回后通过 **Shadow DOM** 渲染极简 **120 字悬浮避雷评分卡**（3 秒定去留）：
       - 综合等级徽章 + **行动级判定**（v1.1：`S 值得收藏精读` / `A 值得看，抓核心` / `B 扫完结论划走` / `C 直接跳过，省下时间`）+ 总分与正文分条（v1.2：正文 /100 = 一手实证 40 + 信息密度 35 + 逻辑诚实 25）+ 预计精读分钟数；
       - **毒点扣分警示条**（v1.1，仅 `penalties.length > 0` 时显示，见第四节）；
       - `定性`（<=45 字犀利判词）
       - `干货/读法`（<=45 字唯一干货点或跳读省时建议）
       - 主题标签（若命中用户屏蔽标签或不在关注标签中，显示轻量灰标「非关注领域」）。
3. **涨粉核心钩子 —— 一键复制评分图卡 PNG**：
   - 评分卡底部内置 `复制图卡` 按钮，纯前端 Canvas 生成 2x 清晰 PNG（含等级、标题/作者、两句核心判词（定性 / 干货）与极克制的底栏署名 `X WorthRead · Powered by @KeoKeoZ`），一键写入系统剪贴板（失败时自动回退为下载 PNG），方便发评论区或晒推引流。
4. **Popup 轻量设置页**：
   - 后端 API Base URL（默认本地 `http://localhost:3000`，仅允许生产 `https://` 或开发回环 `http://localhost` / `http://127.0.0.1`）；
   - 关注/屏蔽主题标签（存在 `chrome.storage.sync`）；
   - 不在扩展侧存储任何管理员/Owner 令牌（本人无限调用仅在后端显式鉴权入口使用 `x-owner-token`，杜绝浏览器同步存储与内容脚本泄露面）。

### 2. 后端抓取、评分与防骗契约（`web/`）
1. **混合双源抓取**：
   - **正文与指标**：请求 `https://api.fxtwitter.com/i/status/{tweet_id}`（支持配置 `HTTP_PROXY` / `HTTPS_PROXY` 方便本地代理联调）：
     - 仅当主帖存在 `tweet.article`（非空正文 `blocks` / `title` / `preview_text`）时视为 X Article，拼接所有文本块作为正文并取 `tweet.article.title`；
     - 普通推文、蓝 V 长贴及仅引用了 X Article 的推文一律直接返回 HTTP `422`（`NOT_LONG_FORM`，「仅支持 X 长文（X Article），普通推文与长贴不参与避雷评级」），0 次调用模型、不写缓存不入榜，并退还单 IP / 全站评级额度（保留防探测计数防刷）。
   - **评论区**：v1.2 起整体删除（不再抓取、不再评分、不再展示），见第五节。
2. **Layer 1 确定性代码计算（绝不依赖 LLM 做算术）**：
   - 计算 `bookmark_to_like_ratio`、`engagement_rate_pct`、`reply_to_like_ratio`、`estimated_read_mins = max(1, Math.round(charLen / 550))`；
   - **后端强校验防越界**：收到模型 JSON 后，`breakdown` 必须恰为 `evidence [0,40]`、`density [0,35]`、`honesty [0,25]` 三项（越界 / 缺项 / 旧口径字段直接 502 拒绝并退额度），后端重算 `content = 三项之和`、`total_score = clamp(content + penalty_total, 0, 100)`（v1.2 口径，毒点见第四节），并严格按阈值定级：`S >= 85`、`A 75–84`、`B 60–74`、`C < 60`。
3. **推理引擎（已 6/6 实测验证的 Vertex AI `gemini-4-hydrogen` `LOW`）**：
   - 端点：`https://aiplatform.googleapis.com/v1/projects/${GCP_PROJECT_ID}/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent`（通过请求头 `x-goog-api-key: ${VERTEX_API_KEY}` 鉴权，禁止放在 URL 查询参数中，所有外部上游请求禁用自动重定向 `redirect: "error"`）
   - 配置：`temperature: 0.2`、`responseMimeType: "application/json"`、`thinkingConfig: { thinkingLevel: "LOW" }`
   - 截断策略：超过 `6000` 字的正文按 `head 3000 + mid 1500 + tail 1500` 截断送入，控制单篇成本约 `$0.014`（6000 字内全文送入）。
   - **生产级已验证 System Prompt（必须原样保留防老好人核心条款）**：
     - 严禁当「老好人」：高收藏、长字数 ≠ 高质量，必须揪出标题党、标题承诺正文未兑现、二手整理、清单凑字、灰区风险；
     - 严禁误杀小众硬核神文（低曝光/低总赞但一手参数/账单/脚本扎实照给 S）；
     - 深度商业复盘/思考长文不强求代码脚本，按真实营收数据与洞察密度给 A/S；
   - **并发合并 + 429 退避保护**：
     - 同一 `tweet_id` 正在评级时，并发请求复用同一个 in-flight Promise（防双倍扣费）；
     - 遇 Vertex AI `HTTP 429 / 503` 自动退避重试（最多 2 次，间隔 2s / 5s），仍失败返回友好状态码 `503` 提示稍后重试。
     - 超时预算（`/api/rate` `maxDuration = 60`）：模型步骤（含重试）总上限 `38s`，且不超过单次请求 `50s` 总预算扣除 FxTwitter（≤18s）已用时间后的剩余；剩余不足 3s 直接不调模型。模型超时一律归类为 `503 MODEL_UNAVAILABLE` 并退还本次 IP / 全站评级额度，不会落成 500 或被 Vercel 504 强杀。
4. **缓存与极简防刷**：
   - 已评结果持久化至数据库（缓存 TTL 默认 `24h`，相同 `tweet_id` 直接秒回，不消耗任何配额与额度）；
   - 免费用户触发**未命中缓存的新评**按**可信代理规范化 IP**每日限额 **`5` 篇**（不采信客户端自报设备 ID），并叠加**全站全局日配额上限**与**不可退还的上游调用硬上限**，在调用任何付费上游前经数据库事务原子预占（且先走免费 FxTwitter 确认长文资格后再调付费的 Vertex AI）；缓存命中完全免费不计次；
   - 请求头 `x-owner-token` 经 SHA-256 定长摘要 `timingSafeEqual` 匹配 `process.env.OWNER_BYPASS_TOKEN` 时跳过每日限额（仅用于服务端/直连工具调用，不进扩展存储）。
5. **公开「X 好文榜」首页（`/`）**：
   - 清爽极简风，按主题标签/等级筛选展示已沉淀的 `S`、`A` 级长文（也可切「避雷区」看典型 `B/C` 反面教材，极有传播性！）；
   - 顶部支持「贴任意 X 长文链接，立刻测值不值得读」（复用 `POST /api/rate`），底部与顶栏挂插件安装指引和 `@KeoKeoZ` 关注入口。

---

## 三、安全红线与验收标准

1. **零凭据泄露**：
   - `VERTEX_API_KEY`、`GEMINI_API_KEY`、`OWNER_BYPASS_TOKEN` 仅通过 `web/.env.local`（本地）或环境变量注入，严禁硬编码或提交至仓库；前端 `extension/` 绝不出现任何服务端密钥。
   - 输入严格校验：`tweet_id` 仅允许纯数字 `/^\d{15,22}$/`，URL 解析仅允许 `x.com` / `twitter.com` 主机名，防 SSRF。
   - `CORS` 仅放行显式配置的源（Chrome extension origin + 同源 web），不无脑配 `*` 配合凭据。
2. **本地验收要求（完成后回报必须附证据）**：
   - 全套单元测试通过（Layer 1 算分/分数钳位/URL 解析/限流逻辑/新旧口径兼容）；
   - `extension/` 构建产物可直接通过 Chrome / Ego Browser「加载已解压的扩展程序」加载，无控制台报错；
   - `web/` 本地启动（`npm run build` 通过 + `next dev` / `next start` 跑通），通过本地 `web/.env.local` 注入模型 API Key（不提交、不打印明文）完成至少 **2 篇真实 X Article 的端到端联调**（FxTwitter → Vertex AI / Gemini → 落库缓存 → 好文榜页面渲染正常），附浏览器真实截图与单测日志；
   - **绝不擅自推送 GitHub 或部署上线**，本地验收完直接回报，由总管安排 `安全检查` 审计后呈交 K哥拍板。

---

## 四、v1.1 迭代：毒点扣分项 + 逻辑诚实度 + 行动级判定

> 唯一实现：`web/src/shared/scoring.ts`（纯函数 + 常量、零依赖）。Web 后端经 `layer1.ts` / `vertex.ts` / `db.ts` 引用，扩展经 esbuild 以 `../../web/src/shared/scoring` 打包，BYOK 本地评分、悬浮卡、Popup、PNG 图卡全部复用，杜绝两份逻辑漂移。产品护城河：公共缓存 + 公开好文榜；**不**把个人画像揉进公共总分。（v1.2 起分项口径见第五节，本节毒点规则不变。）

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
# v1.2 起（v1.1 时为 content_45 + replies_35 + metrics_20，见第五节）
raw_total     = clamp(content,0,100)   # content = 一手实证 + 信息密度 + 逻辑诚实
penalty_total = clamp(sum(points), -30, 0)
total_score   = clamp(raw_total + penalty_total, 0, 100)
grade         = S >= 85 | A 75–84 | B 60–74 | C < 60
```

模型给出的 `total_score` / `grade` / 任何 penalty 合计一律丢弃重算。持久化守卫与公开读取守卫（v1.2 起为 `resolveRecordScore`）要求 `total_score` 与 `grade` 与上述重算结果一致且 `raw_total > 0`，被篡改的总分不会入库或上榜。

### 4. Prompt 补强（Vertex 与 BYOK 同一份正文 `buildScoringSystemPrompt`）

- 正文（v1.2 起 0–100，逻辑诚实为独立子维度 0–25）纳入**逻辑与诚实度**：主动声明适用前提、数据边界与局限性的作者（含非技术类商业/营销/方法论实操复盘）同档给高分；明显幸存者偏差、强行归因、以偏概全扣分；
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

---

## 五、v1.2 迭代：100% 纯正文评分（去掉「评论区」与「互动比值」两个维度）

> 原因（K哥 2026-12-05 拍板）：互动数据和评论区对新文章都没有参考意义——刚发出时 0 回复、0 互动，这两项只会让新文吃亏、让刷赞/情绪钩子的旧文虚高。v1.2 起两者都彻底去掉，只按正文含金量打分。

### 1. 新口径（`SCORING_VERSION = 2`，唯一事实源 `web/src/shared/scoring.ts`）

```
CONTENT_RUBRIC = { evidence: 40 一手实证, density: 35 信息密度, honesty: 25 逻辑诚实 }   # 唯一权重常量，和 = 100
content       = evidence + density + honesty          # 0–100
penalty_total = clamp(sum(points), -30, 0)            # 毒点规则不变
total_score   = clamp(content + penalty_total, 0, 100)
grade         = S >= 85 | A 75–84 | B 60–74 | C < 60  # 阈值不变
```

| 子维度 | 满分 | 看什么 |
| --- | --- | --- |
| 一手实证 `evidence` | 40 | 亲自跑通的实测、真实参数/报错/账单/营收或实盘数据、可复现命令或脚本；二手整理、无出处数据低分（商业复盘不强求脚本） |
| 信息密度 `density` | 35 | 有效信息与独特洞察的密度；铺垫冗长、车轱辘话、清单凑字、通用常识、鸡汤低分 |
| 逻辑诚实 `honesty` | 25 | 声明前提 / 数据边界 / 局限性加分；幸存者偏差、强行归因、以偏概全、拿个例当规律扣分 |

- 模型 JSON：`"breakdown": {"evidence": 0-40, "density": 0-35, "honesty": 0-25}`（必须恰好这三项）；旧口径字段（`content_45` / `replies_35` / `metrics_20`）、`metrics`、自报 `content` 总分、越界或缺项一律 `502 MODEL_INVALID_OUTPUT` 并退额度，绝不静默误算。删除 `reply_sentiment`。
- Prompt：给出三个子维度定义与总分参考档（沿用 v1 的 40/30/20 下限按同一换算缩放：89–100 / 67–88 / 44–66 / 0–43），逻辑诚实与「无实质内容，直接跳过」全部保留；明确告诉模型拿不到也不应推测任何互动数据。
- **冷启动公平**：模型输入（`buildModelUserPayload`，Vertex 与 BYOK 共用）只有 `title`、`content`（超长截断）、`content_truncated`、`full_char_len`、`estimated_read_mins`；不传点赞/收藏/转发/浏览/评论/任何比值，也不传作者。单测断言请求体里没有这些字段。
- 展示元信息（阅读时长、公开赞/藏数）保留在记录 `metrics` 中，只用于展示与 v1.1 插件兼容，与评分链路隔离；「藏/赞」「互动率」「回复/赞」等比值展示全部删除。

### 2. 删除清单

- 后端：`replies.ts`（`RepliesProvider` / twitterapi.io）、`TWITTERAPI_IO_KEY`、水评过滤（`isWaterReply` / `filterWaterReplies`）、评论超时预算、模型调用的 `metrics` 入参；出站新增白名单（仅 `api.fxtwitter.com`、`aiplatform.googleapis.com`、`generativelanguage.googleapis.com`，HTTPS），其余域名在发请求前拒绝。
- 扩展：BYOK「TwitterAPI.io Key」输入与存储、`host_permissions` 中的 `https://api.twitterapi.io/*`、信息流「高藏赞比」初筛签（`computeLocalPreScreenHint` 与 `bookmarkToLikeRatio`）；`SAVE_BYOK_SECRETS` 只接受 `geminiApiKey` / `geminiModel`。
- 展示：好文榜卡片、页头「模型权重」（改为 `100% 纯正文：一手实证 40 + 信息密度 35 + 逻辑诚实 25`）、悬浮避雷卡、Popup、2x PNG 图卡全部改为正文 /100 + 三个子维度条，不再出现评论与互动维度。

### 3. 旧缓存换算（读取时，纯函数 `resolveRecordScore` / `convertLegacyContent`）

- 区分口径：`ratings.scoring_version`（新增可空 `INTEGER`）；正文子维度存新增可空列 `ratings.content_parts_json`。Postgres `ADD COLUMN IF NOT EXISTS`，SQLite 先查列再加；不做破坏性迁移。`NULL` = v1 旧行，`2` = 新行，其他值 fail closed。另外只有带 v1.2 固定说明文案（`reply_sentiment`）的行才按新口径读——滚动部署 / 回滚期间旧实例覆盖了 v1 数据但没清 `scoring_version` 的行会按旧行换算，不会被误读。
- v1 旧行：先按旧公式对账（被篡改的行不服务），再 `content = round(content_45 × 100 / 45)`（45→100、38→84、22→49、0→0），丢弃评论分与互动分，按新公式重算总分与等级；旧行没有子维度（`parts: null`），界面只显示一条正文分。**库里原始数据不改**；好文榜排序、统计用换算后的分。
- 新行写入：`total_score` 为新口径；旧的 NOT NULL 列存兼容值——`content_45 / replies_35 / metrics_20` 由 content 依次填满（和恰等于 content），评论列写固定说明。回滚到 v1.1 后端时这些行仍能按旧公式对账、总分一致（回滚安全）。

### 4. 已安装 v1.1 插件兼容（API 出口 `toWireRecord`，唯一的兼容边界）

- v1.1 插件 `validateRatingRecord` 用旧公式严格对账并要求评论字段存在。API 记录（`/api/rate`、`/api/ratings/batch`、`/api/leaderboard`）在新字段 `scoring_version: 2`、`breakdown.content / parts` 之外，额外附带上面的旧字段拆分与固定评论说明（`reply_sentiment: "v1.2 起改为纯正文评分，不再评估评论区与互动"`、`replies_source: "unavailable"`、计数 0）。内部逻辑全部按新口径运行。
- 不变量（单测穷举 content 0–100 × 3 种子维度组合 × 3 组毒点）：任一 API 记录同时通过 v1.2 校验与冻结的 v1.1 校验（git `8573453` 原样拷贝的测试夹具），且两者算出的总分、等级相同；路由级测试覆盖 batch / leaderboard / rate。
- v1.1 插件界面会把新正文分按 45/35/20 拆开显示在旧的三条分项里（总分与等级正确）；升级到 v1.2 插件后显示正确的正文 /100。
- v1.2 插件同时兼容旧后端：无 `scoring_version` 的 v1 记录按旧公式对账后同样换算；插件输出恒为新口径，经消息传递 / 队列写回再次校验幂等。

### 5. BYOK 旧 Key 清除

Service Worker 启动、`onInstalled`、`onStartup` 时执行 `purgeLegacyByokFields`：在与 Popup 保存同一个 BYOK 临界区内读原始存储项，含 `twitterApiIoKey` 时按「保存」流程重写为只含 `geminiApiKey` / `geminiModel` 的条目（Gemini Key 原样保留；只剩旧数据时整项删除），并回读确认字段集合完全一致 / 条目已不存在；失败如实报告、下次启动重试；全程 TRUSTED_CONTEXTS 与过渡记录保护不变。

### 6. 上线顺序

v1.2 后端兼容 v1.1 插件，v1.2 插件兼容 v1.1 后端，两者部署先后都不会坏。但网页下载区块的直链按 `web/package.json` 版本生成（`…/releases/download/v1.2.0/x-worth-read-extension-v1.2.0.zip`），**必须先发 GitHub Release v1.2.0（上传 ZIP），再部署网页**，否则直链 404。
