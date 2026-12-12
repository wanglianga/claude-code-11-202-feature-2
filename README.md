# 场馆公众疏散图 · 公布工具与公众看图页

用随题的 **React 19 + TypeScript + Vite 6** 实现的展览馆三层疏散图发布系统，对应题目场景：

- 展览馆开门前临时封闭二楼一段楼梯；值班员在**值班发布端**确认封闭并签发通告/批次；
- 入口公众屏不重启，观众在**公众看图页**点击「检查最新指引」即可取得当前通告（不刷新整页）；
- 通告到达后 250 ms 内撤去二楼旧路线/箭头/旧东口，改为通告中获准公开的**临时指引**并标注「图纸正在更新」；
- 新二楼改图（主线、出口、本图图例全部符合本批通告）资料到齐后 350 ms 内自动恢复完整图面，无需再次点击；
- 迟到的旧二楼资料（被代理暂缓的旧响应）按批次代次守卫丢弃，不能覆盖临时指引或已恢复的新图；
- 观众可任选两层并排查阅（默认一楼，可并看二/三楼；支持 `?floor=2&side=3` 深链）；
- 一层更正/换版不触发其他楼层大图重传：楼层资源按版本化稳定 URL 组织，会话内内存缓存 + 在途去重，换版只拉二楼新增件。

**202-2 文字问路入口（本批次新增，可纯键盘与读屏完成）**

- 公众看图页下半部为「文字问路」：起点只列**当前楼层获准公开的展位**，通道只采用本楼已批准的**有向公开通道**，从展位所属入口节点出发；
- **普通模式**按当前开放通道计算；**无阶模式**只走全程无台阶且净宽达到所选宽度的通道，宽度可在 **70–110 厘米间按整数填写，净宽相等即可通行**；
- 按附件长度求**总路程最短**路线，同长时先比出口编号（小者优先），再按通道编号序列字典序区分；按实际行走顺序逐行给出公开方向提示与出口；无满足条件的路线时读出「当前找不到合适路线，请联系前台」，**绝不改报台阶路线**；
- 值班员可在验收环境公布二楼活动坡板「放好/收起」（`server.py`/Docker 的鉴权 API，或测试代理的 `/__ctrl/ramp`）；观众端每次提交询问与每 1.5 秒轮询读取当前状态，路线、结果标题与读屏可访问状态全部基于**已收到的当前选择与通行状态**；
- 读者正在核对旧回答时，坡板/宽度/模式/楼层/起点一旦改变，旧回答立即标注 `role="alert"` 的**失效提示**，并可用同一组输入在答案区内键盘重问；读屏可访问的回答不会把旧路线当作当前结果；
- 公开件中**馆内通道（`public:false`）与二楼已撤回的楼梯指引整体为零**：构建期剔除、不落盘，验收对 dist 目录、实际响应、界面 DOM 与浏览器无障碍树做词表扫描。

成品是**纯静态站点**（`dist/`），可直接发布到任意静态托管；另附仅用 Python 标准库的 `server.py`（静态托管 + 模拟发布 API + 鉴权交接台账）与 Docker/Compose 一键启动。

> 题目复现附件解包在任务环境 `/task-input/fixture.zip`；本工程已把其中 `materials/`（制图交接资料与四个 SVG 底图、两份批次约定）复制到仓库 `materials/`，交班人可仅凭随包源码重建两个发布批次。

---

## 1. 快速开始

### 1.1 本地开发（需要 Node 22 / npm 10；数据构建用 Python 3.10+ 标准库）

```bash
npm install            # 已配置 npmmirror 源也可直接用默认源
npm run dev            # http://127.0.0.1:5173/  公众看图页
                       # http://127.0.0.1:5173/publisher.html  值班发布端
```

### 1.2 构建静态发布件

```bash
npm run build          # 生成 public/data（默认 current=open）并 vite build 到 dist/
npm run preview        # 本地预览 dist（http://127.0.0.1:4173）
```

`npm run build` 会先执行 `python3 scripts/build_data.py`，从 `materials/` 生成**仅含审定公开内容**的 `dist/data/`（Vite 把 `public/` 拷入 `dist/`），随后构建两个 HTML 入口。

### 1.3 一键启动（含值班发布 API，推荐验收/演示）

```bash
npm run server         # 等价于 python3 server.py，默认 http://127.0.0.1:8080
```

- 公众看图页：<http://127.0.0.1:8080/>
- 值班发布端：<http://127.0.0.1:8080/publisher.html>

### 1.4 Docker / Compose（交付要求的一键启动）

```bash
docker compose up --build        # 构建并启动，宿主机 http://localhost:8080
# 或
docker build -t venue-evacuation . && docker run --rm -p 8080:8080 venue-evacuation-publication:1.0.0
```

镜像为两阶段构建：`node:22-bookworm-slim` 内装 `python3` 跑数据生成与 Vite 构建；运行阶段用 `python:3.12-slim` 运行 `server.py`（仅标准库）。Compose 带健康检查。容器内通过发布端「确认二楼封闭 · 签发封闭批次」会改写容器内 `dist/data/current.json`；重启容器回到构建默认的 open 批次。

---

## 2. 测试账号

值班发布端为**模拟站点**登录（无真实场馆账号/外部接口）：

| 账号 | 口令 | 说明 |
| --- | --- | --- |
| `duty` | `Duty@2026` | 值班员；`server.py`/Docker 模式走 `POST /api/login` 换取模拟令牌，`/api/publish`、`/api/handover` 与 `POST /api/ramp`（坡板放好/收起）需 `Authorization: Bearer venue-duty-sim-token-2026`；纯静态托管下为同口令的本地演示登录 |

公众看图页**无需登录**。观众端的 `GET /api/ramp`（当前坡板状态）免登录只读，响应 `Cache-Control: no-store`。

---

## 3. 两个发布批次与数据契约

### 3.1 目录（构建产物 `dist/data/`）

```
data/
  current.json                    # 当前生效指针（构建默认 open；发布端/代理可切换）
  open/
    pointer.json                  # 原批次指针 seq=1
    floors/1.open.json            # 一楼完整自包含图纸（路线/出口/公开地点/标记/本图图例/问路步骤）
    floors/2.open.json            # 二楼原批次
    floors/3.open.json            # 三楼
  closed/
    pointer.json                  # 封闭批次指针 seq=2（F1/F3 仍指向 open/ 同一文件，F2 替换为 closed）
    notice.json                   # 封闭通告（标题 + 普通/无阶临时指引原文，来自 release-closed.json）
    floors/2.closed.json          # 二楼修订完整图（detour 普通路线 + 改走东口@568,110 + backup 无阶路线）
  wayfinding/
    1.json / 2.json / 3.json      # 202-2 文字问路网络（schema venue-wf/1，仅 public=true 有向通道）
```

问路网络每层约 2.1 KiB，紧凑契约为：`r` 获准公开展位元组 `[短编号,名称,入口节点]`（二楼 63 个，未进审批来样的 2-4/2-5 不出现）、`x` 出口节点→名称（仅 5/7/8/9）、`e` 有向边元组 `[通道编号,from,to,米数,净宽cm,无阶0/1,需坡板0/1,公开方向提示]`。二楼审批来样里的馆内交班通道（边 11）与已撤回楼梯（边 12，文字「已撤回的楼梯指引」）均为 `public:false`，构建期整体剔除、其文字不落盘；`needsRamp=1` 的边 1/9/10 仅在前台公布坡板放好时可通行。坡板状态不写进静态文件，运行时以 `GET /api/ramp` 取得（静态托管降级为同域本机会话状态并明确标注来源）。

指针示例（`current.json`）：

```json
{
  "schema": "venue-release/2", "seq": 2, "batch": "closed",
  "issuedAt": "2026-12-12T09:06:00+08:00",
  "notice": "closed/notice.json",
  "floors": {
    "1": { "rev": "open",  "map": "open/floors/1.open.json" },
    "2": { "rev": "closed","map": "closed/floors/2.closed.json" },
    "3": { "rev": "open",  "map": "open/floors/3.open.json" }
  }
}
```

图纸 JSON 为自包含契约（`schema: venue-map/1`）：`routes`（`walk` 普通通道 / `step-free` 无阶通道，均实画并在末端生成指向当批出口的箭头）、`exits`（出口坐标/名称/颜色/引用图例）、`rooms`（仅 `visible=true` 的公开地点元组 `[key,name,x,y]`，已剥离 `internal` 工作字段）、`marks`（104 个公开标记 `[x,y,legendKey]`）、`legend`（**本图内**图例定义：出口圆形图例 + 该层标记引用的共用线稿编号；两个楼层的同名编号各自只在本图命名空间解释）、`guide`（公布的路线步骤）。

### 3.2 发布治理（零泄露）

`scripts/release_lib.py` 按随题 SVG 的审定标记过滤：

- 仅采纳 `data-approval="public"` 的路线；封闭二楼 SVG 中被改判为 staff 的旧 `main` 路线、`staff-passage` 馆内路线一律剔除；
- `<use>` 出口/标记本身须为 public，且其 `href` 指向的图例定义也必须是 public —— 因此「公开 use 却引用 staff-mark」的 `馆内测绘参考` 标记与 `馆内交班门` 一并剔除；
- 交接单中 `visible=false` 的 8 个「馆内交接点」房间（含封闭批次中改判的 2-5）不进入公开件，所有房间的 `internal`（`馆内值班-*`）字段不落盘；
- 构建后 `scripts/build_data.py` 对 `public/data` 做敏感词自检；`verify/run-acceptance.cjs` 再对整个 `dist/`、全部数据响应体与最终 DOM 做词表扫描。

完整审定/驳回台账生成在仓库 `reports/build-audit.json`（**不在**发布目录）；运行 `server.py` 后，值班端登录还可经鉴权的 `GET /api/handover` 查看逐图纳入/驳回明细（该接口读仓库 `materials/`，匿名返回 401）。

### 3.3 运行时状态机（`src/app/releaseStore.ts`）

`检查最新指引` → 拉 `current.json`（`cache:no-store`）→ 若指针带 `notice`：先取通告，同一轮提交把通告楼层切到 `temporary`（旧 SVG 卸载），并立即并行加载该楼层新全图；新图经**版次/楼层/必填通道/全部图例引用**校验后原子切换为 `map(closed)`。每个楼层有请求代次令牌 + 指针 URL 双重守卫与同 URL 在途去重：被代理暂缓的旧 `2.open.json` 晚到后判为 `stale-token`/`pointer-superseded` 丢弃；面板卸载重挂不会重复发起被延迟的请求。所有数据经会话内 `planCache` 复用，已看楼层换版不重新下载。

---

## 4. 重建两个发布批次（交班流程）

```bash
npm run build-batches
# 生成 release-open/   （完整站点，data/current.json 指向 open，原批次）
# 生成 release-closed/ （完整站点，data/current.json 指向 closed，封闭批次）
```

也可手动分别构建：

```bash
npm run build:open-dir      # = npm run build 后复制 dist -> release-open
npm run build:closed-dir   # = MAPS_RELEASE=closed npm run build 后复制 dist -> release-closed
```

按题目复现说明，可用两个目录 + 任意静态服务器/浏览器测试代理，在**同一地址**先提供 `release-open/`、再切换到 `release-closed/` 来复现发布；本工程的验收代理 `verify/test-proxy.cjs` 直接在同一 `dist` 上虚拟切换 `current.json` 并注入延迟/挂起，等价且更精确。

---

## 5. 验证方式与实测结果

### 5.1 自动化三时序验收（Chromium 1000×740）

```bash
npm run verify
```

脚本会自动启动 `verify/test-proxy.cjs`（127.0.0.1:8099，支持批次切换、按 URL 延迟、挂起/放行、字节与请求记录），用 Playwright Chromium 跑三个空白会话场景，产出：

- `verify/acceptance-results.json`（全部断言与原始计时/网络记录）
- `verify/report.md`（人读记录，含每场景等待资料、公共图例重复获取、出画时点）
- `verify/shots/*.png`（各关键帧截图）

> 本机已预装全局 Playwright 与 Chromium（`~/.cache/ms-playwright/chromium-1255`），脚本会优先用项目内 `playwright`，找不到时回退 `/opt/node-22/lib/node_modules/playwright`。在其他机器上可 `npm i -D playwright && npx playwright install chromium`。

另含发布端/API/坡板/七份问路单验收：

```bash
npm run verify:publisher   # 自启 server.py:8090，25 项断言（登录/鉴权边界/签发/坡板 API/七份问路单）
npm run verify:ask         # 202-2 纯键盘+读屏九阶段验收（见 5.3）
```

### 5.2 本次实际执行结果（2026-12-12，容器内普通本地连接，连续多轮稳定）

**`npm run verify`：29/29 断言通过，三场景全部 ✅**（连续两轮）。关键实测：

| 核对项 | 上限 | 实测 | 结论 |
| --- | --- | --- | --- |
| S1 空白会话 一楼→并看二楼，实收 current+F1+F2 数据 | 18 KiB（18432 B） | **13655 B**（268+6689+6698） | ✅ 余量 4777 B |
| S2 二楼紧急新增 notice+2.closed 文件 | 12 KiB（12288 B） | **6930 B**（225+6705，按文件实际字节） | ✅ 余量 5358 B |
| 通告到达→临时指引出画（应用内 performance 计时） | 250 ms | **1.2 ms**（S2/S3 均 ~1–5 ms 量级） | ✅ |
| 最后新资料到达→新版全图可查阅 | 350 ms | **1.9 ms**（S2）/ **8.5 ms**（S3） | ✅ |
| 换版后一楼/三楼已看几何/图例重复下载 | 0 | `refetch13=[]`；`2.closed` 仅请求 1 次 | ✅ |
| S3 迟到旧 `2.open` 放行后覆盖新图 | 不得覆盖 | 仍为 `closed`，旧响应记 `stale-response-discarded` | ✅ |
| dist / 两批次目录 / 运行时数据 / 最终 DOM 敏感内容 | 0 | 词表扫描全部 clean | ✅ |
| 页面 JS 错误 | 0 | 三场景均无 | ✅ |

**`npm run verify:publisher`：25/25 通过**，含坡板 API 边界（匿名 GET 可读、匿名 POST 401、非布尔参数 400、令牌可放好/收起）与附件七份问路单全部命中：80/90 cm 无阶（坡板放好）分别得西侧/东侧无阶出口；坡板收起后 80 cm 改走东侧、100 cm 无合适路线并提示联系前台；一楼普通走东口；三楼 3-71 无阶 95 cm 走东侧；坡板恢复后二楼回到西侧。

### 5.3 文字问路键盘/读屏验收（Chromium 1000×740，空白会话，关缓存 + 4 倍 CPU 降速）

```bash
npm run verify:ask
```

`verify/run-ask-acceptance.cjs` 全程只用键盘（Tab/方向键/空格/回车/数字键），自动启动测试代理（127.0.0.1:8097，含 `/__ctrl/ramp` 坡板控制与 no-store 的 `/api/ramp`），按附件七份问路单顺序跑完九个阶段，产出 `verify/ask-acceptance-results.json`、`verify/ask-report.md` 与 `verify/shots/ask-*.png`。**本次实测 59/59 断言通过**，关键结果：

| 阶段（附件问路单） | 输入 | 坡板 | 实测回答 | 回答耗时 |
| --- | --- | --- | --- | --- |
| 1 二楼 2-1 无阶 80 cm | 同展位 | 放好 | 通道 1→2，**西侧无阶出口**，26 m | 71 ms |
| 2 同展位无阶 90 cm | 改宽度 | 放好 | 通道 3→6，**东侧无阶出口**，44 m（旧回答先标失效） | 21 ms |
| 3 撤回坡板后无阶 80 cm | 同展位 | 收起 | 通道 3→6，**东侧无阶出口**，44 m（不报坡板/台阶路线） | 18 ms |
| 4 无阶 100 cm | 改宽度 | 收起 | **当前找不到合适路线，请联系前台**（无任何出口/步骤） | 22 ms |
| 5 一楼 1-1 普通 | 换楼 | — | 通道 7，**东口**，19 m | 15 ms |
| 6 三楼 3-71 无阶 95 cm | 换楼 | — | 通道 5→6，**东侧无阶出口**，22 m | 15 ms |
| 7 回二楼无阶 80 cm | 恢复坡板 | 放好 | 通道 1→2，**西侧无阶出口**，26 m（网络零重复下载） | 24 ms |
| 8 焦点在答案区时撤回坡板 | 不离开答案区 | 收起 | 失效 alert 在 **2–3 ms** 出现；Tab+回车重问得东侧路线，焦点回答案区 | 15 ms |
| 9 连续切换宽度/状态 | 压力核对 | 放好 | 每次变化旧回答立即失效；重问后状态一致 | 15 ms |

字节与时限实测（问路相关数据：三层 `wayfinding/*.json` + `/api/ramp`，重复取得照计）：

| 核对项 | 上限 | 实测 | 结论 |
| --- | --- | --- | --- |
| 导航 → 首次二楼回答实收指引数据 | 4.5 KiB（4608 B） | **2238 B**（二楼网络 2130 + 两次坡板状态） | ✅ |
| 末次回二楼答完累计实收 | 12 KiB（12288 B） | **7352 B**（三层网络各 1 次 + 轮询/提交坡板读取） | ✅ |
| 资料齐备后提交 → 正确回答/失效提示 | 180 ms | 多轮实测回答均 **≤ 71 ms**（最近一轮 13–62 ms）；坡板变更 → 失效提示 **2–3 ms** | ✅ |
| 三层问路网络重复下载 | 0 | 每层仅 1 次，同起点改宽/重问全部命中内存缓存 | ✅ |
| dist / 实际响应 / DOM / CDP 无障碍树中的馆内通道与撤回楼梯 | 0 | 词表扫描全部 clean；F2 公开边仅 1–10、无馆内节点 10 | ✅ |
| 读屏可访问性 | 按行可读 | 答案区可聚焦（tabIndex=-1）、坡板状态与直播区 `role=status`、失效 `role=alert`、步骤为有序列表；无障碍树含全部步骤与出口 | ✅ |

### 5.4 手动复现题目三时序

1. **时序 A**：`npm run server`（或 `npm run preview`），空白 Chromium 1000×740 打开 `http://127.0.0.1:8080/`，确认默认一楼完整图；在「并排楼层」选「2 层 · 二楼」，确认二楼原批次图（main/backup、东口@568,62）。DevTools Network 中 `current.json + 1.open.json + 2.open.json` 合计 13655 B。
2. **时序 B**：另开空白会话，先选并排「3 层」看完一楼+三楼，再改并看「2 层」；在发布端（另一标签 `/publisher.html`，`duty/Duty@2026`）点「确认二楼封闭 · 签发封闭批次」（server 模式即写指针），或用 `verify/test-proxy.cjs` 的 `/__ctrl/delay`（匹配 `closed/floors/2.closed.json`，2000 ms）+ `/__ctrl/switch {mode:'closed'}` 模拟通告先到、新图迟到 2 秒；回到公众页点「检查最新指引」：250 ms 内二楼变为临时指引+「图纸正在更新」，旧 main/箭头/旧东口消失；等待期间切换并看一楼/三楼，图面与缓存不变；约 2 秒后二楼自动出 `closed` 新图（detour→改走东口）。
3. **时序 C**：用代理 `/__ctrl/hold`（匹配 `open/floors/2.open.json`）挂起旧二楼，打开 `/?floor=2` 看到加载态；切 closed 后点检查，先收通告显临时指引、新图正常出画；再 `POST /__ctrl/release` 放行旧响应，确认二楼仍是 closed 新图（旧资料被丢弃）。

更完整的逐帧记录见 [`docs/验收记录.md`](docs/验收记录.md) 与自动生成的 [`verify/report.md`](verify/report.md)（含截图）。

---

## 6. 代码结构

```
index.html / publisher.html      两个 Vite 入口（公众页 / 发布端）
src/
  viewer.tsx                     公众看图页（楼层选择、检查最新指引、布局）
  publisher.tsx                  值班发布端（登录、批次签发、生效表、交接台账、重建说明）
  styles.css                     两入口共用样式
  types.ts                       数据契约与控制器接口
  app/releaseStore.ts            发布指针/缓存/状态机/时限里程碑（useSyncExternalStore）
  app/askRouting.ts              202-2 公开有向图筛选与最短路径（米数→出口编号→通道编号序）
  app/askStore.ts                问路网络缓存 + 坡板状态轮询/降级 + 字节与计时埋点
  app/views.ts                   640×300 坐标、观察窗 0-6、接入侧判定
  app/instrument.ts              事件环与 performance 计时
  components/MapFigure.tsx       SVG 实画（路线/箭头/出口/标记/地点，保留 data-* 验收钩子）
  components/MapPanel.tsx        楼层面板（loading/temporary/map 三相位、观察窗、图例）
  components/TemporaryGuide.tsx  通告临时指引
  components/AskEntry.tsx        202-2 文字问路入口（键盘/读屏、失效提示、答案区焦点管理）
scripts/release_lib.py           审定过滤/数据组装/问路网络构建/交接台账（构建与 server 共用）
scripts/build_data.py            生成 public/data + 泄露自检 + 字节核算
scripts/build-batches.sh         重建 release-open / release-closed
server.py                        静态服务 + /api/login|state|publish|ramp|handover（标准库）
verify/test-proxy.cjs            时序/延迟/挂起/字节代理 + 虚拟 /api/ramp 与 /__ctrl/ramp
verify/run-acceptance.cjs        图面三场景 Chromium 验收与报告
verify/run-ask-acceptance.cjs    202-2 文字问路键盘/读屏九阶段验收与报告
verify/run-publisher-flow.cjs    发布端/API/坡板/七份问路单验收
materials/                       随题交接原件（plans.json、release-*.json、4 个 SVG、wayfinding-networks.json）
Dockerfile / docker-compose.yml / .dockerignore
```

## 7. 运行时与边界说明

- 仅使用题目指定的 React/TypeScript/Vite 栈与 Python 标准库构建脚本；不依赖外部地图/字体/接口，所有媒体与数据均为本地合成样本。
- 公众页与发布端均为静态构建；`server.py` 的发布 API 是「模拟站点」的一部分，用于让值班员动作在本机/容器内真实改写当前指针/坡板状态并供验收联动；静态托管（如对象存储 + CDN）下，发布动作由 `npm run build-batches` 产出的批次目录/部署流程完成，坡板切换降级为同域本机会话状态（界面明确标注「本机会话（静态托管默认）」），发布端会给出降级指引。
- 问路计算全部在浏览器本地完成：每层网络只下载一次，轮询只取约 77 B 的坡板状态；同一起点连续调整宽度、撤回/恢复坡板均不产生网络重复下载，回答与失效提示在 180 ms 内出现。
- 本任务交付的是带业务操作页面的前端/全栈工程，按约束不要求 OpenAPI/Swagger；`server.py` 的 JSON 接口已在上方与代码中说明。
