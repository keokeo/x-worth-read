# X WorthRead · X 长文避雷评分插件 & 公开好文榜

> **3 秒定去留**：在 X（Twitter）刷到 **X 长文（X Article）** 前，先看 **100% 纯正文** 的避雷评分（只看标题与正文，不看点赞/收藏/评论，冷门新文与爆款老文同一把尺子），揪出标题党、二手拼凑与 AI 注水，同时不误杀低曝光硬核一手实测（普通推文与蓝 V 长贴不参与评级）。

- **公开体验站（X 好文榜）**：[https://x-worth-read.vercel.app](https://x-worth-read.vercel.app)
- **固定 Chrome 扩展 ID**：`kbpceplfigpjpddnhflkjilflecghfnj`
- **作者**：[@KeoKeoZ](https://x.com/KeoKeoZ)

---

## 核心功能

1. **信息流避雷徽章（零 X 额外请求）**
   - 仅识别 X 信息流与阅读页中真正的 **X 长文（X Article）**，自动跳过普通推文、蓝 V 长贴以及仅引用了 X 长文的普通推文；
   - 批量防抖查询公共缓存，已评长文直接秒亮 `S 必读 / A 值得读 / B 扫一眼 / C 偏水` 等级徽章。
2. **刷流自动收录待评级队列 & Popup 工作台**
   - 刷 X 信息流时自动把遇到的长文收录至本地 `chrome.storage.local` 待评级队列（绝不自动消耗 AI 额度），扩展图标角标实时显示待评数量；
   - 打开插件 Popup 即可单篇评级、串行批量评级（遇限流/额度不足自动暂停）、查看已评摘要或清空队列。
3. **Shadow DOM 120 字悬浮避雷卡**
   - 点击卡片上的「避雷评级」后，以 **Closed Shadow DOM** 渲染隔离样式的悬浮避雷卡，3 秒给出：综合等级 + **行动级判定**（S `值得收藏精读` / A `值得看，抓核心` / B `扫完结论划走` / C `直接跳过，省下时间`）与正文 `/100` 及三个子维度分条（一手实证 `40` / 信息密度 `35` / 逻辑诚实 `25`）、预计精读时长、**定性判词**与**唯一干货/跳读建议**；
   - **毒点扣分警示条（v1.1）**：模型识别出 AI 注水 / 标题党贩卖焦虑 / 软广钩子时，单独列出并在总分中确定性扣除，例如 `毒点扣分 -12：软广钩子(-8) · AI注水(-4)`；无毒点时不占空间。
4. **本地主题标签过滤**
   - 在插件设置中自定义「关注主题标签」与「屏蔽主题标签」（存 `chrome.storage.sync`），不感兴趣领域的文章会在悬浮卡中轻量灰标提示「非关注领域」。
5. **一键复制评分图卡 PNG**
   - 纯前端 Canvas 生成 2x Retina 清晰评分图卡 PNG（含行动级判定与毒点警示条，文字先测量换行再动态计算画布高度，不裁切不重叠），一键写入剪贴板（不支持时自动回退为下载 PNG），方便发评论区避雷或分享讨论。
6. **公开「X 好文榜」**
   - Web 端支持按等级（`S/A 精选`、`B/C 避雷反面教材`）、主题标签、评分/收藏排序浏览，并支持直接粘贴任意 X 长文链接在线测评分；卡片同样展示行动级判定与毒点警示条。

### 评分规则（v1.2，Web 后端与扩展 BYOK 共用 `web/src/shared/scoring.ts` 同一份实现）

- **100% 纯正文**：正文含金量 `0–100` = 一手实证 `0–40` + 信息密度 `0–35` + 逻辑诚实 `0–25`（主动声明前提/数据边界/局限性加分，幸存者偏差/强行归因/以偏概全扣分）；子维度与满分只在 `CONTENT_RUBRIC` 一处定义；
- v1.2 起彻底去掉「评论区」与「互动比值」两个维度：新文章刚发出时没有回复、没有互动，这两项没有参考价值；模型输入只有标题与正文（不传任何点赞/收藏/转发/浏览/评论数据，也不传作者），保证冷启动公平；
- 毒点扣分 `penalties`：`ai_fluff` 单项 `[-15,0]`、`clickbait_anxiety` 单项 `[-10,0]`、`soft_ad` 单项 `[-15,0]`，每类至多 1 条、最多 3 条，合计钳位 `[-30,0]`；
- `total_score = clamp(基础分 + 毒点合计, 0, 100)`，等级 `S ≥ 85`、`A 75–84`、`B 60–74`、`C < 60`，全部由代码确定性重算，绝不信任模型算术；
- 旧缓存记录（v1.0 / v1.1 口径，`scoring_version` 为空）读取时确定性换算：`content = round(content_45 × 100 / 45)`、丢弃评论分与互动分，再按新公式重算总分与等级（库里原始数据不改，好文榜按换算后的分排序；旧记录没有子维度，只显示一条正文分）；
- 兼容已安装的 v1.1 插件：API 记录额外附带旧字段 `content_45 / replies_35 / metrics_20`（由新正文分依次填满，三者之和恰等于 `content`），v1.1 插件按旧公式对账仍然通过且总分一致。
- 好文榜与悬浮卡仍显示阅读时长和公开的赞/藏数，仅作参考，不参与评分。

---

## 零风控与安全架构

X WorthRead 从设计之初坚持 **零账号风控 + 最小权限 + 零凭据泄露**：

- **零爬 X、零碰 Cookie**：插件绝不调用 X 内部 GraphQL，绝不自动翻页/抓取评论，绝不读取或外传用户 X Cookie；仅读取页面 DOM 已渲染的纯数字 `tweet_id` 与公开互动数字。
- **最小化权限清单**：
  - 零 `<all_urls>`、零 `optional_host_permissions`、零 `cookies` 权限；
  - `host_permissions` 精确限定为 5 个白名单域名：公开好文榜（`https://x-worth-read.vercel.app/*`）、本地开发回环（`http://localhost:3000/*`、`http://127.0.0.1:3000/*`）、FxTwitter（`https://api.fxtwitter.com/*`）与 Google AI Studio（`https://generativelanguage.googleapis.com/*`）。
  - 后端出站同样只允许 `api.fxtwitter.com`、`aiplatform.googleapis.com`、`generativelanguage.googleapis.com`（仅 HTTPS），其余一律在发请求前拒绝。
- **固定扩展 ID + 严格 CORS**：`manifest.json` 仅包含用于固定扩展 ID（`kbpceplfigpjpddnhflkjilflecghfnj`）的 RSA 公钥，私钥绝不入库；生产后端通过 `ALLOWED_EXTENSION_IDS` 精确放行。
- **前端 XSS 与隔离防线**：插件源码与构建产物中 **0 处** `innerHTML` / `outerHTML` / `insertAdjacentHTML`，全部使用纯 DOM API（`createElement` / `textContent`）+ Closed Shadow DOM + `event.isTrusted` 校验 + 响应 Schema 强校验。
- **服务端 SSRF / 限流 / 重定向防线**：严格校验 `tweet_id` 与 `x.com` / `twitter.com` 域名防 SSRF；所有上游出站请求强制 `redirect: "error"` 且 Key 仅通过请求头传递；按可信代理 IP 限流并叠加全站硬上限保护（已缓存文章永远免费秒回）。

> **安全声明**：本公开仓库源码及所有发布的扩展压缩包中均**不包含任何默认 API Key、服务端密钥或私钥文件**。

---

## Chrome 插件安装与 2 种使用方式

### 安装插件（Chrome / Edge / Chromium 内核浏览器）

最省事：打开好文榜首页 [x-worth-read.vercel.app](https://x-worth-read.vercel.app/#install-guide)，点「下载 Chrome 插件」即可拿到最新发布包，页面上附 4 步安装说明（下载直链由 `web/package.json` 的 version 生成，发版时与 `extension/manifest.json` 同步即可）。

1. 下载发布包 `x-worth-read-extension-v1.2.0.zip`（[GitHub Releases](https://github.com/keokeo/x-worth-read/releases/latest)）并解压，或在本地构建：
   ```bash
   cd extension
   npm install
   npm run build
   ```
2. 打开 `chrome://extensions`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择解压后的目录（或 `extension/dist/`）。
4. 确认加载后的扩展 ID 为 `kbpceplfigpjpddnhflkjilflecghfnj`，前往 `https://x.com` 即可使用。

### 方式一：免配置直接用（推荐新手）

- 安装后**无需任何配置**，默认连接公开体验站 [`https://x-worth-read.vercel.app`](https://x-worth-read.vercel.app)；
- 已缓存的长文无限次免费秒出结果；未缓存的新长文享受每日免费新评额度。

### 方式二：BYOK 自带 API Key（无限本地直连）

如果你不想受公共额度限制，或希望评分请求完全走自己的 API 额度：

1. 点击插件图标 → 切换到 **设置** Tab → 展开 **自带 API Key（BYOK，可选）**；
2. 填入你的 **Google AI Studio `Gemini API Key`**（可在 [Google AI Studio](https://aistudio.google.com/apikey) 申请），可选填自定义模型名（默认 `gemini-2.5-flash`）；
   - v1.2 起不再需要 TwitterAPI.io Key：升级后插件会自动从本机删除旧版保存的 TwitterAPI.io Key（回读确认已删除），Gemini Key 原样保留；
3. 点击 **保存设置**。

**BYOK 隐私与安全边界**：
- 所有 BYOK Key **仅保存在本机 `chrome.storage.local`** 的独立存储键中，**绝不写入 `chrome.storage.sync`**；
- 绝不会回传给网页 Content Script，也**绝不上传至好文榜服务器**；
- 启用 BYOK 后，点击「避雷评级」由后台 Service Worker 直接请求 FxTwitter 与 Google AI Studio（Key 仅放请求头、`redirect: "error"`），完全不请求好文榜后端评分接口；随时可点击「清空本地 Key」一键清除并切回免费公共站点。
- 保存 Key 前插件会先把 `chrome.storage.local` 锁定为 `TRUSTED_CONTEXTS`（仅插件自身页面与后台可读，x.com 页面里的内容脚本读不到）；浏览器不支持或锁定失败时**拒绝保存 Key**。
- 启用 BYOK 期间，信息流**不会**把你刷到的 Tweet ID 发给好文榜的批量缓存查询接口（`/api/ratings/batch`），只显示本机已评过的结果；内容脚本每次批量查询前都会向后台确认最新 BYOK 状态，后台也会再拦截一次。
- 信息流只收录**当前真正可见于视口**的长文卡片（屏幕外、零尺寸或隐藏的节点一律忽略），滚动到新长文时即时收录。

---

## 1 分钟自部署指南（Vercel + Neon Postgres）

如果你想自己部署一套独立的好文榜与评分后端：

### 1. 准备数据库与模型 Key

- **数据库**：在 [Neon](https://neon.tech)（或 Vercel Marketplace Postgres）免费创建一个 Postgres 数据库，复制 `DATABASE_URL` 连接串（本地开发留空会自动使用 SQLite）。
- **模型 Key（二选一，优先 Vertex AI）**：
  - **快速上手（推荐）**：设置 `GEMINI_API_KEY`（Google AI Studio Key）与可选 `GEMINI_MODEL=gemini-2.5-flash`；
  - **GCP Vertex AI**：同时设置 `VERTEX_API_KEY` + `GCP_PROJECT_ID`（必填，无硬编码默认值）+ 可选 `VERTEX_MODEL=gemini-4-hydrogen`。

### 2. 部署到 Vercel

1. Fork 本仓库并在 Vercel 导入项目，将 **Root Directory** 设置为 `web`；
2. 在 Vercel Project Settings → Environment Variables 中配置环境变量（参考 `web/.env.example`）：

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 二选一 | Google AI Studio Key（未配 Vertex 时自动启用，默认 `gemini-2.5-flash`） |
| `GEMINI_MODEL` | 可选 | Google AI Studio 模型名，默认 `gemini-2.5-flash` |
| `VERTEX_API_KEY` | 二选一 | Vertex AI API Key（配置后优先于 `GEMINI_API_KEY`） |
| `GCP_PROJECT_ID` | Vertex 必填 | 你的 GCP Project ID（仅 Vertex 模式需要，必须显式填写） |
| `VERTEX_MODEL` | 可选 | Vertex 模型名，默认 `gemini-4-hydrogen` |
| `DATABASE_URL` | 生产推荐 | Neon / Postgres 连接串（留空则仅适合本地 SQLite 开发） |
| `TRUST_PROXY` | 生产必填 | Vercel 设为 `true` |
| `TRUSTED_PROXY_HEADER` | 生产必填 | Vercel 设为 `x-forwarded-for` |
| `TRUSTED_PROXY_HOPS` | 生产推荐 | Vercel 设为 `1` |
| `APP_ORIGIN` | 生产推荐 | 你的正式域名，例如 `https://your-domain.vercel.app` |
| `ALLOWED_EXTENSION_IDS` | 生产推荐 | 允许跨域访问的扩展 ID，例如 `kbpceplfigpjpddnhflkjilflecghfnj` |
| `DAILY_FREE_LIMIT` | 可选 | 单 IP 每日免费新评上限，默认 `5` |
| `GLOBAL_DAILY_RATE_LIMIT` | 可选 | 全站每日免费新评软上限，默认 `100` |
| `GLOBAL_DAILY_HARD_LIMIT` | 可选 | 全站每日上游调用硬上限，默认 `150` |

3. 点击 **Deploy**；部署完成后，在插件「设置」中把后端 API 地址改为你的 Vercel 域名即可。

---

## 本地开发与测试

```bash
# 1. 启动 Web 后端与公开好文榜（Next.js 15）
cd web
cp .env.example .env.local
# 在 .env.local 填入 GEMINI_API_KEY 或 VERTEX_API_KEY + GCP_PROJECT_ID
npm install
npm run typecheck && npm test && npm run dev

# 2. 构建与测试 Chrome MV3 插件
cd ../extension
npm install
npm run typecheck && npm test && npm run build
```

## 已知限制

以下三点为当前版本已知、尚未处理的边界情况，计划上线后再补：

1. **可见内容采集的裁切边缘**：当长文卡片位于带边框的滚动容器内、文字恰好落在容器裁切边缘，或文本框越界不足 1px 时，可见性判断可能放行，被裁掉的整段文字可能进入本地待评摘要。
2. **评级额度退回**：数据库提交成功但确认丢失，且 4 秒内的补退也失败时，单 IP 与全站当日评级额度可能少退回一次，之后不会补回。
3. **Key 写入或删除一直没有返回**：保存或清空本地 API Key 时，如果浏览器的写入或删除操作一直没有返回结果，只要插件后台持续存活，好文榜公共缓存查询可能一直被拦截（只会少显示公共评分，不会因此外发任何数据）。

## 目录结构

```text
x-worth-read/
├── README.md        # 项目说明与部署指南
├── SPEC.md          # 产品与安全契约规格书
├── web/             # Next.js 15 App Router（评分 API + 公开 X 好文榜）
└── extension/       # Chrome Manifest V3 插件（源码 + esbuild 构建脚本）
```
