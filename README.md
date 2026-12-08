# 住宅区域交接台 · 缺陷保障核对页（任务 173-4）

虚构住房竣工交接演练：在既有「住宅区域交接台」的**交接区域与业主身份**上，新增**缺陷保障核对页**，
把「尾款是否已付」与「东卧室缺陷保函是否有效」作为两个独立问题分别回答；
核对单由服务端按**对应时点**的付款记录与保函状态制作，第 0 日有效、第 10 日无展期则失效。

全部为本地虚构样例，无数据库、无外部服务、不接真实门锁。

## 一、本题要解决的旧页缺陷（来自附件 `/task-input/fixture.zip` 的复现）

附件是旧网页的可运行复现（`python lab.py dist`，我已在独立目录解包运行并用 Chromium 实测）：

| 旧页问题 | 实测证据 | 本交付的修复 |
| --- | --- | --- |
| 网页一打开就加载「制作核对单的程序」 | `dist/index.html` 经响应头 `Link: </print.mjs>; rel=modulepreload` 在冷开时抢载 `print.mjs`，实测响应体 **23,971 B（23.4 KiB > 16 KiB）**，其中 550 个 `字段标签 0000…0549` 是从不使用的填充 | 删除 preload 头（`dist/lab.json` 的 `headers` 为空）；冷开只加载 `index/warranty.html + styles.css + app.js`，**`app.js` 实测 11,937 B（11.66 KiB ≤ 16 KiB）**；核对单改为点击时才向服务端发起制作请求，页面不携带臃肿制作程序 |
| 款项到账后用一条「已结清」盖掉仍待核的保函 | 旧 `app.js` 的 `status()` 在 `paid && !cover` 时直接返回 `已结清`；Chromium 实测点「登记尾款到账」后保函行显示 `已结清` | 尾款状态卡与保函状态卡**完全独立**：尾款到账只标「尾款已付」；保函在 `/confirm.json` 独立确认前恒为「待核」，页面 DOM 不出现任何结清戳记；保函状态只由「已确认 + 模拟日 day 与 `until=10`/展期」计算 |
| 待核时下载可能拿到单据 | 旧页仅有前端 `if(!cover||!paid)` 一道闸 | **双闸门**：前端不满足前提就不发出制作请求；服务端 `POST /api/checklist` 对未确认请求返回 **409**。Chromium 实测待核点击下载：无下载事件、无 `/api/checklist` 请求、提示「不得取得核对单」 |
| 同会话留第 0 日与第 10 日两份凭据时，文件可能共用同一状态 | 旧模块单例缓存 `print.mjs`，两份文件靠同一个 `status()` 字符串生成 | 每次下载都发带 `day` 的制作请求；服务端按该时点读取付款台账、保函确认与展期记录渲染，两份文件的单号/日期/状态各自正确；另跑了「柜台只留第 0 日凭据」的独立冷会话场景 |

### 业务与时点规则（严格按题面与附件数据）

- 尾款：**10,000 元**，第 **0 日（基准日 `2026-12-08`）**到账，记录号 `PMT-E17-FINAL-10000`；到账即标「尾款已付」，该付款记录固定在第 0 日，不随后续模拟日改变。
- 保函：`dist/confirm.json` 原样沿用附件确认数据 `{"id":"BG-E17","amount":2000,"until":10}`，对应**东卧室缺陷**，保额 **2,000 元**。
- 状态判定与附件参考语义一致：`day < until` 为有效，`day == until` 即到达上限判失效；`dist/extensions.json` 中 `BG-E17` 展期列表为空（**第 10 日没有展期**）。
  - 第 0 日（`2026-12-08`）确认后下载 → 核对单标出 **保障有效**（有效期至第 10 日）。
  - 推进到第 10 日（`2026-12-18`）后再下载 → 尾款仍已付，核对单必须标出 **保障已失效**。
- 文件名含保函号、时点与状态，例如 `BG-E17-核对单-第0日-保障有效.txt`、`BG-E17-核对单-第10日-保障已失效.txt`（`Content-Disposition` 同时给出 ASCII 回退名与 RFC 5987 中文名）。

## 二、目录结构

```
.
├── server.py                 # 标准库服务器：静态托管 dist/ + 核对单制作 API（保留 lab.json 延迟/头与 no-store）
├── Dockerfile                # python:3.12-slim 一键启动（COPY server.py dist，CMD server.py dist --port 8080）
├── docker-compose.yml        # 端口 8080:8080，restart unless-stopped
├── .dockerignore / .gitignore
├── dist/
│   ├── index.html            # 业主入口 /：交接区域（东/西/客厅房间资料）+ 内嵌缺陷保障核对区
│   ├── warranty.html         # 新增「缺陷保障核对页」/warranty.html（同一交接台外壳与业主身份）
│   ├── app.js                # 业主端唯一脚本（11,937 B）：房间切换 + 两状态机 + 闸门 + 制作请求/下载
│   ├── styles.css            # 共享样式
│   ├── confirm.json          # 附件原样：保函独立确认 BG-E17 / 2000 / until=10（lab 配置 175ms 延迟）
│   ├── payments.json         # 虚构付款台账：第 0 日竣工尾款 10,000 元记录
│   ├── extensions.json       # 展期记录：BG-E17 为空（第 10 日无展期）
│   └── lab.json              # 演练清单：仅 /confirm.json 注入 175ms 延迟；无任何 preload 头
└── tests/
    ├── package.json          # playwright 1.65.1；npm test -> node verify.mjs
    ├── verify.mjs            # 173-4 专项 Chromium 验证（冷开预算/全流程/两份文件取证/闸门/单凭据场景）
    └── results/              # 实测产物（gitignore）：warranty-verify.md/.json、files/*.txt、截图
```

> 说明：仓库基线提交 `4df3a12` 自带的 `tests/verify.mjs` 属于上一迭代「交接竞态/工长分权」演练，
> 其依赖的 `dist/foreman.html`、`state.js` 等不在本题交付范围（`.gitignore` 排除 `**/dist/`，工作区初始无 `dist/`）。
> 本任务按题面「增加缺陷保障核对页」重建了业主交接区域并以本题专项脚本替换 `tests/verify.mjs`；旧脚本仍可在 git 历史中追溯。

## 三、本地启动

### 方式 A：Python 标准库（无需安装依赖，推荐用于验证）

```bash
cd /workspace/173-feature-4
/opt/python-3.12/bin/python3 server.py dist --port 8080
# 等价：python3 server.py dist --port 8080
```

打开：

- 业主交接区域（含内嵌核对区）：<http://127.0.0.1:8080/index.html>（根路径 `/` 同页）
- **缺陷保障核对页（本题主页面）**：<http://127.0.0.1:8080/warranty.html>

### 方式 B：Docker 一键启动

```bash
cd /workspace/173-feature-4
docker compose up --build        # 或 docker build -t handover-console:1.0.0 . && docker run -p 8080:8080 handover-console:1.0.0
# 访问 http://127.0.0.1:8080/warranty.html
```

> 本验证容器内没有 `docker` CLI（已确认 `command not found`），因此 Dockerfile/compose 已交付并逐行核对、
> 但**未在本机实际构建**；功能验证全部用方式 A 的同一 `server.py`（即镜像 CMD 执行的命令）完成。

### HTTP 接口（本地虚构）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /`、`GET /index.html`、`GET /warranty.html` | 业主交接区域 / 缺陷保障核对页 |
| `GET /app.js`、`GET /styles.css` | 前端资源（`app.js` 11,937 B） |
| `GET /confirm.json` | 附件保函独立确认数据（175ms 演练延迟，`Cache-Control: no-store`） |
| `GET /api/payments` | 第 0 日尾款 10,000 元付款台账 |
| `POST /api/checklist` | 制作核对单；请求体 `{"day":0|10,"confirmed":true}`；成功返回 `text/plain; charset=utf-8` 核对单原文与 `X-Checklist-No`/`X-Warranty-Status` 头；未确认 → `409 guarantee_not_confirmed`；非法 day → `400` |

## 四、测试身份与手工演练步骤

本演练**没有登录体系与账号密码**：沿用交接台「角色由入口 URL 决定」的设计，本题只使用**业主身份**
（`/index.html` 业主入口，页面标注「E17 户业主（本地虚构演练身份）」）；柜台操作即页面上的四个按钮：

1. 打开 <http://127.0.0.1:8080/warranty.html>，初始为「尾款 10,000 元 · 待付」「保函状态：待核」。
2. 点 **登记尾款到账（第 0 日 · 10,000 元）**：尾款卡变绿「尾款 10,000 元 · 已付」，显示记录号 `PMT-E17-FINAL-10000`；保函卡仍为「待核」。
3. 直接点 **下载核对单**：出现「保函仍为待核…不得取得核对单」，**不下载任何文件**（网络面板无 `/api/checklist`）。
4. 点 **独立核验保函（/confirm.json）**：保函卡显示「BG-E17 · 2,000 元 · 保障有效」（第 0 日）。
5. 点 **下载核对单**：得到 `BG-E17-核对单-第0日-保障有效.txt`（1,305 B）。
6. 点 **推进到第 10 日（无展期）**：模拟时点变 `第 10 日（2026-12-18）`，保函卡变红「保障已失效」，尾款仍为已付。
7. 再点 **下载核对单**：得到 `BG-E17-核对单-第10日-保障已失效.txt`（1,370 B），文件状态行为「本时点保障状态：保障已失效」。
8. 「柜台只留第 0 日凭据」场景：另开一个禁缓存新会话，从 `/index.html` 内嵌核对区只做步骤 2/4/5，即只得到第 0 日单（验证脚本已自动覆盖）。

## 五、本地验证方式（Chromium，已实际执行）

前置：Node 22 与 Playwright 1.65.1 + Chromium（本容器已全局预装；`tests/node_modules/playwright`
已软链到 `/opt/node-22/lib/node_modules/playwright`，故可直接运行）。其他机器可在 `tests/` 下
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install` 后用本机 Chromium。

```bash
# 终端 1
/opt/python-3.12/bin/python3 server.py dist --port 8080
# 终端 2
cd tests && /opt/node-22/bin/node verify.mjs        # 可用 BASE_URL=http://host:port 改地址
```

脚本以 `cacheEnabled:false` 的全新上下文做**真冷开**，自动完成上述全部步骤，输出：

- `tests/results/warranty-verify.md`：人工可读报告（含两份文件全文与断言表）；
- `tests/results/warranty-verify.json`：机读取证（请求体、响应体字节、用时、逐项核对）；
- `tests/results/files/`：浏览器实际下载落盘的三份核对单（两份主场景 + 单凭据场景）；
- `tests/results/shot-warranty-day0-valid.png`、`shot-warranty-day10-expired.png`、`shot-index-embedded-day0.png`。

### 实测结论（2026-12-08 于本容器 Chromium 1255 / Playwright 1.65.1 执行，51/51 PASS，退出码 0）

**冷开脚本预算（冷开到首份结算状态稳定后实测）**：

| 入口 | 冷开请求顺序 | 脚本响应体 | 预算 |
| --- | --- | --- | --- |
| `/warranty.html` | `/warranty.html → /styles.css → /app.js` | `/app.js` = **11,937 B = 11.66 KiB** | ≤ 16 KiB ✅ |
| `/index.html` | `/index.html → /styles.css → /app.js` | `/app.js` = **11,937 B = 11.66 KiB** | ≤ 16 KiB ✅ |

两个入口均**未请求 `print.mjs` 或任何核对单**；初始稳定状态均为「尾款待付 / 保函待核」。

**首次与再次生成取证（同一会话连续两份；用时为点击到 Playwright 下载事件的墙钟）**：

| 次序 | 制作请求 | 请求体 | 响应体字节 | 落盘文件字节 | 点击→下载 | 实际文件名 |
| --- | --- | --- | --- | --- | --- | --- |
| 首次（第 0 日） | `POST /api/checklist` | `{"day":0,"confirmed":true}` | **1305 B** | 1305 B（完全一致） | **45 ms** | `BG-E17-核对单-第0日-保障有效.txt` |
| 再次（第 10 日） | `POST /api/checklist` | `{"day":10,"confirmed":true}` | **1370 B** | 1370 B（完全一致） | **49 ms** | `BG-E17-核对单-第10日-保障已失效.txt` |
| 单凭据场景（独立冷会话，首页内嵌区） | `POST /api/checklist` | `{"day":0,"confirmed":true}` | 1305 B | 1305 B | 54 ms | `single-BG-E17-核对单-第0日-保障有效.txt` |

另记录：待核状态下的下载尝试**无下载事件、零制作请求**；未确认直连接口返回 **409**；非法 `day` 返回 **400**；
`/confirm.json` 实测 200、40 B、耗时约 0.185 s（配置 175 ms 延迟生效）。

**打开两份实际文件逐字段核对（已用编辑器/Read 打开 `tests/results/files/` 下原件核对）**：

| 核对项 | 第 0 日文件（sha256 `20f9319a…f40afb38ba`） | 第 10 日文件（sha256 `53fb5dca…a5ddf68225`） |
| --- | --- | --- |
| 保函号 | `保函号：BG-E17` ✅ | `保函号：BG-E17` ✅ |
| 保函金额 | `保函金额：2,000 元（CNY 2000）` ✅ | 同左 ✅ |
| 日期 | `生成时点：第 0 日（基准日 2026-12-08，当日日期 2026-12-08）`；尾款到账第 0 日 ✅ | `生成时点：第 10 日（…当日日期 2026-12-18）`；尾款记录仍为第 0 日 2026-12-08 ✅ |
| 保障状态 | `本时点保障状态：保障有效` ✅ | `本时点保障状态：保障已失效（第 10 日到达有效期上限第 10 日且无展期）` ✅ |
| 尾款 | `金额：10,000 元（CNY 10000）`、`尾款状态：已付` ✅ | 同左（付款记录不随时点改变）✅ |
| 展期 | `展期记录：无` ✅ | `展期记录：无` ✅ |

单凭据场景的第 0 日文件与主场景第 0 日文件 **sha256 完全相同**（`20f9319a…`），证明相同时点的制作结果确定、
「只留第 0 日凭据」与「同会话留两份」两条路径都按对应时点记录生成。完整 51 项断言见
`tests/results/warranty-verify.md` / `warranty-verify.json`。

## 六、边界说明

- 状态与时点均为本地虚构演练：模拟日由页面按钮推进（0 ↔ 10），基准日固定 `2026-12-08`；服务端无写入、无会话状态，
  核对单由请求中的时点与磁盘上的样例记录确定性生成，便于冷开复现。
- 所有响应带 `Cache-Control: no-store`；验证使用禁缓存上下文与 `transferSize`/响应体双重统计。
- 附件原包 `/task-input/fixture.zip` 仅用于复现旧页与取用 `confirm.json` 数据，未提交原包；参考站曾在 `/tmp` 独立目录运行，与本工程互不影响。
- 本项目含可操作的前端页面（全栈小服务），按任务约束不要求 OpenAPI/Swagger UI；接口契约以上表与 `server.py` 为准。
