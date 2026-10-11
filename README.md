# situation-board · 赛事攻防态势大屏

给领导看的投屏看板：左屏排名与动态，中屏攻防态势地球，右屏基础设施健康度。

**独立子项目**，与 `r2s-server`、`web/` 无构建依赖，可单独部署到任意一台能同时访问
ret2shell 与 Grafana 的机器上。

![大屏效果](docs/screenshot.png)

---

## 1. 它回答什么问题

一块投屏要在 10 秒内回答四个问题，四个问题对应四个视觉分区：

| 分区 | 回答的问题 | 数据来源 |
|---|---|---|
| 左上 · 积分排名 | 谁在领先？梯队差距多大？最近谁在得分？ | ret2shell 记分牌 |
| 左下 · 解题动态 | 刚刚发生了什么？谁过了、谁错了？ | ret2shell 提交日志 + 实时推送 |
| 中间 · 攻防态势 | 整体局面如何？哪些题被打穿了？ | 提交日志 + 统计 + 题目清单 |
| 中下 · 得分趋势 / 网络流量 | 走势如何？攻击热度高不高？ | 记分牌历史 / Prometheus |
| 右上 · 节点资源 / 靶机容器 | 平台稳不稳？容器构成如何？ | Prometheus（kube-state-metrics） |
| 右下 · 靶机可用性 | 每台靶机在不在跑？谁在吃资源？谁的流量异常？ | Prometheus（cAdvisor） |

三个列表（积分排名、解题动态、靶机可用性）都**自上而下往返滚动**：到底停留片刻，再滚回顶部。
积分排名只渲染后端下发的前若干行（副标题会如实写成「前 50 / 648 支队伍」）：
全场 600+ 支队伍全画出来接近 26000px，按 15px/s 滚动单程就要半小时，观众永远看不到榜首。

> 自动滚动的位置由 `src/lib/autoscroll.ts` 用**浮点累加器**自己持有，绝不从
> `element.scrollTop` 读回累加。浏览器会把滚动位置吸附到整数像素，写入 0.3px 再读回来是 0；
> 早期版本用 `scrollTop += speed * delta` 累加，60fps 下每帧只前进 0.2–0.3px，
> 于是每一帧都被吸附抹平——只有切回标签页的第一帧因为 delta 被钳到 64ms 才勉强挪动一格。
> 这就是「切到标签页时滚了一点点，然后就再也不动」的完整原因。

设计上的两个关键取舍：

- **固定 1920×1080 舞台整体缩放**。整块看板画在一张固定画布上，用 CSS transform 缩放
  去适配实际分辨率。布局永不回流，因此 1080p、2K、4K 上的构图比例与字号层级完全一致。
- **令牌只留在服务端**。ret2shell 的推送 token 与 Grafana 的只读 token 都只存在于 BFF
  进程里，浏览器拿到的只有归一化后的数据。

视觉语言参考 i春秋的「烽火监控」态势大屏，三件事一起构成那个味道：

- **玻璃面板而不是实心色块。** 面板是半透明的（`backdrop-filter` + 低透明度底色），
  星空要能透上来；实心面板会把背景切成一堆深色矩形，那正是"不像"的主要来源。
  标题条是一条从实到虚的蓝色光带，标题用白色压在亮端，左侧一个三角标起手。
- **星空背景。** 舞台底是深海军蓝，叠一层右侧的蓝紫星云、球体背后的暖光、
  以及 260 颗缓慢漂移的星点；面板全部浮在它上面。
- **大字号 + 同心环节点。** 题目标签直接以 19px 白字压在球面上（带深色描边），
  节点画成两层细环 + 高亮核心的"靶环"，而不是单圈加实心点。

配色是**深海军蓝的底 + 皇家蓝的主色 + 金色的强调**（底色取值贴着参考图实测出来的
页面底 `#161c4e`、表格暗行 `#001f61`、亮行 `#002c71`）。
界面用色全部来自 `src/styles/board.css` 的 `@theme` 令牌（按角色命名：
`hud-primary` / `hud-gold` / `hud-danger` / `hud-success` / `hud-aux`），
要换配色只改这一处即可。canvas 与 ECharts 读不到 CSS 变量，题目分类、图表系列这类
需要多个可分辨颜色的场景另有一套色板，在 `src/lib/theme.ts` 里。

---

## 2. 快速开始

### 2.1 源码运行

```bash
cd situation-board
pnpm install

cp .env.example .env      # 先保持 MOCK_MODE=true，直接看效果
pnpm start                # http://127.0.0.1:8802
```

`.env.example` 默认 `MOCK_MODE=true`：内置一套随时间连续演进的模拟数据，
不连接任何外部系统，用来验收布局、给领导演示构图，或作为联调前的基线。

确认界面没问题后，把 `.env` 里的 `MOCK_MODE` 改成 `false`，填好两组凭据，
然后**先跑一次探针**——它会把「配置能不能用」一次性问清楚，并且不打印任何密钥：

```bash
pnpm probe              # 体检：可达性、登录、权限、指标齐备度
pnpm probe --write-env  # 顺便把探测到的 game id / token / 数据源 uid 写回 .env
```

探针会报告：Grafana 令牌对应什么身份、Prometheus 数据源的 uid、账号能否登录、
比赛列表、推送 token 是否可自动获取、以及统计与题目清单能不能读到。

```ini
RET2SHELL_BASE_URL=https://your-ret2shell
RET2SHELL_GAME_ID=1
RET2SHELL_ACCOUNT=svc-board          # 服务账号，见 3.1
RET2SHELL_PASSWORD=...

GRAFANA_URL=http://grafana.example:3000
GRAFANA_TOKEN=<只读 Service Account Token>
GRAFANA_PROM_DATASOURCE_UID=<Prometheus 数据源的 uid>
```

开发时用两个终端，改前端自动热更新：

```bash
pnpm dev                  # Vite，:5174，/api 自动代理到 :8802
pnpm dev:server           # node --watch，改后端自动重启
```

生产部署就是 `pnpm build` 之后再 `pnpm start` —— 同一个进程既提供 API / WebSocket，
也托管前端静态资源，不需要 nginx。

### 2.2 容器部署

仓库自带 `Dockerfile`（BuildKit，多阶段）与 `docker-compose.yml`。镜像里是构建好的
`dist/` 加 BFF，跑起来同样是一个自带前端与 WebSocket 的进程——宿主机不需要装 Node，
也不需要 nginx。

```bash
docker build -t situation-board:latest .        # podman 同样可用

docker run -d --name situation-board \
  -p 8802:8802 --env-file .env \
  situation-board:latest
```

用 compose 更省事，端口会跟着 `.env` 里的 `PORT` 走：

```bash
cp .env.example .env          # 首次
docker compose up -d --build
docker compose logs -f        # 启动时的配置告警在这里
```

几个容器环境下特有的点：

- **`.env` 不在镜像里。** `.dockerignore` 把它挡在构建上下文外，平台账号与 Grafana
  令牌只在运行时经 `--env-file` / `env_file` 注入。换环境只换这一份文件，不动镜像。
- **容器里的 `127.0.0.1` 是容器自己。** `.env` 默认写的 `http://127.0.0.1:8080`
  在裸机上正确，在容器里会指向空处。要连宿主机上的 ret2shell 或 Grafana 就改成
  `host.docker.internal`：

  ```ini
  RET2SHELL_BASE_URL=http://host.docker.internal:8080
  PROMETHEUS_URL=http://host.docker.internal:9090
  ```

  compose 文件已经加了 `host.docker.internal:host-gateway` 映射（Docker Desktop
  自带这个名字，Linux 上需要这一行）。若两者本来就在同一个 compose 网络里，
  直接用服务名当主机名更省事。
- **探针打的是 `/api/ping`，不是 `/api/board/health`。** 后者在数据源不可达时返回
  503，而大屏本就该在那种情况下继续展播；拿它当健康检查，Grafana 一抖动容器就会
  被判死重启，等于用一块坏屏换掉一块好屏。
- **进程以非 root 用户运行**，`/app` 不可写，因此 `pnpm probe --write-env`
  在容器里用不了——回写配置只在源码部署时有意义，容器里改 `.env` 然后重建即可。
  纯体检照常可用：

  ```bash
  docker exec situation-board node scripts/probe.mjs
  ```

想先离线看效果，不必改镜像，`MOCK_MODE=true` 就走内置模拟数据：

```bash
docker run --rm -p 8802:8802 -e MOCK_MODE=true situation-board:latest
```

镜像默认走 npm 镜像源（`registry.npmmirror.com`）加速安装；网络在境外时换回官方源：

```bash
docker build --build-arg NPM_REGISTRY=https://registry.npmjs.org -t situation-board:latest .
```

---

## 3. 配置说明

完整字段见 [.env.example](.env.example)，这里只讲容易踩坑的几项。

### 3.1 ret2shell 的认证边界（重要）

平台的认证规则不是直觉上的那样，务必了解：

| 接口 | 需要的凭据 |
|---|---|
| 比赛详情 `/game/{id}` | **匿名** |
| 积分排名 `/game/{id}/team` | **匿名** |
| 单位清单 `/account/institute` | **匿名** |
| 全局统计 `/game/{id}/statistics` | **比赛管理员** |
| 题目清单 `/game/{id}/challenge` | 登录 + 已验证 + 具备参赛资格 |
| 事件推送 `/event/connect` | **比赛 token**（只用于 WebSocket） |

两点结论：

1. **比赛 token 只能用来订阅 WebSocket**，它不能读取任何 HTTP 接口 ——
   平台没有任何一处 HTTP 中间件会检查它。
2. **投放排行榜不需要任何凭据**。只有「全局统计」与「题目清单」是可选增强，
   取不到时对应面板静默降级，其余面板不受影响：
   - 题目清单缺失时，中间的地球会从事件流与得分历史里逐步学习题目，
     比赛跑起来之后节点会自然补齐（未被打过的题暂时不显示）。
   - 需要这两个增强时，在 `RET2SHELL_AUTH_HEADER` 里填
     `Authorization: Bearer <jwt>` 或 `Basic <base64(账号:密码)>`。
     平台没有 Cookie 会话机制；JWT 的续期令牌由平台通过 `Set-Token` 响应头下发，
     BFF 会自动沿用。

### 3.2 Grafana 取数

两条路径二选一，`PROMETHEUS_URL` 优先：

- **直连 Prometheus**（推荐，延迟最低）：`PROMETHEUS_URL=http://prometheus.monitoring:9090`
- **走 Grafana 数据源代理**（不想暴露 Prometheus 时）：只填 `GRAFANA_URL` +
  `GRAFANA_TOKEN`，BFF 会请求
  `{GRAFANA_URL}/api/datasources/proxy/uid/{GRAFANA_PROM_DATASOURCE_UID}`。

只读令牌的获取方式：Grafana → 管理 → 服务账户 → 新建，角色选 **Viewer**，
再生成令牌。数据源 uid 在 Grafana → 连接 → 数据源 → 打开 Prometheus，
看浏览器地址栏 `/datasources/edit/<uid>`。

### 3.3 需要的指标
看板假定集群装的是最主流的组合。任一组缺失只影响它自己的面板，
其余面板照常工作，快照里会记录是哪个查询失败。

| 来源 | 指标 | 对应面板 |
|---|---|---|
| node_exporter | `node_cpu_seconds_total`, `node_memory_MemAvailable_bytes`, `node_memory_MemTotal_bytes`, `node_filesystem_avail_bytes`, `node_filesystem_size_bytes`, `node_load1` | 节点资源 |
| node_exporter | `node_network_receive_bytes_total`, `node_network_transmit_bytes_total`, `node_netstat_Tcp_CurrEstab` | 网络流量 |
| kube-state-metrics | `kube_pod_status_phase`, `kube_pod_container_status_restarts_total` | 靶机容器 |
| **cAdvisor**（kubelet 内置） | `container_cpu_usage_seconds_total`, `container_memory_working_set_bytes`, `container_network_receive_bytes_total`, `container_network_transmit_bytes_total` | 靶机可用性 |
| Prometheus 自身 | `up`, `ALERTS` | 健康检查（`/api/board/health`） |

**容器类指标一律受 `K8S_NAMESPACE` 约束**，只看比赛靶机，不掺系统组件。
例如 `K8S_NAMESPACE=ret2shell-challenge` 时，靶机容器与靶机可用性都只统计该命名空间。
支持正则（选择器用 `=~`）。节点与网络指标是整机口径，不受此项影响。

`pnpm probe` 会顺带体检这几组指标是否齐备——cAdvisor 与 kube-state-metrics
是两套独立部署的组件，缺哪一组只影响它自己的面板。

### 3.4 数据来源策略：为什么必须回填历史

看板的数据来自四条通道，它们的可靠性完全不同：

| 通道 | 拿到什么 | 什么时候会没有 |
|---|---|---|
| **提交日志**（`/game/{id}/submission`） | 每一次提交：谁、什么时候、哪道题、**对还是错** | 无管理员权限时 |
| 统计 / 题目清单 | 全场总解题数、每题解题数、题目名与分类 | 权限不足时 |
| 记分牌得分轨迹（`/team` 的 `history`） | 每次得分的时间与题目（**只有对的**） | 基本不会 |
| WebSocket 实时推送 | 此刻正在发生的解题 / 错误提交 / 宕机 | **比赛后期几乎必然为空** |

关键在最后一行：**平台的 WebSocket 只推实时事件，不提供任何历史回放。**
比赛进入尾声、或者看板是在比赛开始几天后才上线的，只订阅推送会得到一块
「解题动态全空、每分钟 0.0 次」的屏幕——而领导恰恰最想看这两块。

所以 BFF 以**提交日志**为主数据源回填事件流（`server/history.mjs`）。
它和后台「提交日志」页面是同一份数据，因此连**错误提交**都在里面——
这是记分牌的得分轨迹给不了的（它只记录"得分"那一刻）。

具体做法：

- `submission.id` 自增，用它当**水位线**增量抓取：首轮翻若干页把近期历史拉齐，
  之后每次通常只需一页，因为一旦某页出现已见过的 id 就说明追上了进度
  （`RET2SHELL_SUBMISSION_PAGES` 控制首轮页数）。
- 事件 id 统一为 `s:<提交 id>`，**实时推送与历史回填共用同一 id 空间**，
  因此同一次提交不会因为"先被实时推到、又被日志回填"而在大屏上出现两遍。
- **刻意不做「一血」判定。** 看板只能读到有限时间窗内的提交，窗口外的更早提交无从得知，
  因此"这道题最早的三次正确提交"算出来必然不准。一个不准的竞技指标比没有这个指标更糟，
  所以正确提交一律记为普通解题。
- 首次回填只入库、随快照一次性下发，避免一开屏炸开几十个冲击波；
  之后只把**真正新增**的提交逐条广播。

读不到提交日志时（没有管理员账号），才退回用记分牌历史还原——此时只有正确提交，
面板右上角的状态会如实标成「提交日志」还是退化来源。

此外地球上的解题动画**由前端按「解题动态」列表循环播放**：每 2.6s 取下一个解题，
点亮对应题目的节点、炸开一圈冲击波并升起队名牌。列表里同一支队伍常连着出现多条，
因此挑选时优先避开最近 6 拍出现过的队伍——一轮下来球面上依次亮起的是**不同的队伍**，
而不是同一支队反复闪。

> 这条动画一度由服务端驱动：后端把最近 200 条解题塞进队列，每 2.8s 发一条 `replay` 消息。
> 队列按时间倒序构造，而同一支队常常连着提交很多次，于是队首几十条都是同一支队；
> 每次抓到新提交又会把游标重置为 0。结果屏幕上一直是「刚刚提交的那支队」，看起来像卡住了。
> 现在改由前端按列表顺序轮播，播放内容与左侧列表完全一致，也**不再需要后端为动画伪造事件**
> （`replay` 消息类型与「历史回放」角标已随之移除）。

地球上的题目标签按「长期解题数 + 瞬时热度」排序，因此**数量恒定、只会随球体自转轮换**：
早先只看瞬时热度时，热度一衰减（约 10 秒）满屏名字就只剩当前那一个。

「得分趋势」也会**反复播放"涨上来"的过程**：时间轴一开始只有第一天那么长，
然后用约 5 秒平滑地拉长到最后一个得分点，停 3 秒，再从头来一遍。
纵轴按完整数据定死，所以曲线是真的从底部抬上去的；静态终局图只能说明"现在谁高"，
而分差是什么时候拉开的，只有动态看得出来。
拉伸由 rAF 逐帧驱动（而不是定时器一格一格跳），并让 ECharts 在系列不变时走合并更新
（`EChart` 只在系列名变化时才 `notMerge`），因此每帧的开销只是一个数据与坐标轴更新。

同样的诚实性原则贯穿全屏：跨天的提交在时间列显示 `MM-DD HH:MM` 而不是只有时分；
「解题/分钟」在没有实时事件时自动换成「解题/小时」，且用**实际覆盖时长**折算
（用累计数除以固定窗口会算出一条虚高的曲线）。

---

## 4. 架构

```
浏览器 ──HTTP /api/board/snapshot──▶ ┌──────────────────────┐
   ▲                                 │  BFF (Express 5)     │
   └──WS  /api/board/stream──────────│                      │
                                     │  Prometheus 客户端 ──┼──▶ Grafana / Prometheus（只读）
                                     │  ret2shell 客户端 ───┼──▶ /game/{id}/team 等
                                     │  事件中继 (ws) ──────┼──▶ /event/connect（token）
                                     └──────────────────────┘
```

- `server/index.mjs` —— 入口：HTTP + WebSocket + 静态资源
- `server/state.mjs` —— 汇总与广播中枢，前端**完全不轮询**
- `server/events.mjs` —— 平台事件的中继、归一化与统计
- `server/metrics.mjs` —— PromQL 定义与归一化
- `server/mock.mjs` —— 模拟数据源
- `src/panels/` —— 每个面板一个文件；`src/panels/GlobePanel` 的核心是 canvas 渲染循环

前端通过一条 WebSocket 接收全部增量（`event` / `metrics` / `scoreboard` / `status`），
首屏用一次 `/api/board/snapshot` 拿全量。浏览器看不到协议级 Ping/Pong，
因此前后端各有一层应用层心跳，任一侧失联都会自动重连。

### 排障接口

```bash
curl localhost:8802/api/ping            # 存活探针：进程还在就返回 200，容器健康检查打的就是它
curl localhost:8802/api/board/health    # 各数据源健康度，异常时返回 503
curl localhost:8802/api/board/metrics   # 原始集群指标，用来对账 PromQL
curl localhost:8802/api/board/events    # 最近事件流
```

事件键名曾经真实踩过的坑：平台的 `Event` 枚举带
`#[serde(rename_all = "snake_case")]`，线上键名是**全小写**的
`submission` / `challenge` / `game` / `chat` / `devops`。
一旦按首字母大写去解析，事件会被静默丢弃——大屏照常刷新，但永远不再更新。
`server/events.test.mjs` 把这一点钉住了。

---

## 5. 投屏建议

- 分辨率设成 1920×1080，看板会 1:1 显示；更高分辨率同样可用（整体等比放大，不会错位）。
- 用浏览器 kiosk 模式，避免地址栏和标签页出现在投影上：

  ```bash
  chrome --kiosk --app=http://<看板地址> --incognito
  ```

- 看板自带自愈：WebSocket 断开自动重连，事件流 30s 无心跳自动重建，
  指标查询失败只影响单个面板。长时间无人值守不会卡死。
- 无人操作时鼠标指针会留在画面上。可在浏览器设置里开启「打字时隐藏指针」，
  或用 `unclutter` 之类的小工具。

---

## 6. 开发

```bash
pnpm typecheck    # tsc --noEmit
pnpm test         # node --test，覆盖事件归一化与 PromQL 聚合
pnpm build        # 产物在 dist/
```

加新面板的路径：在 `src/panels/` 新建组件 → 用 `components/Panel` 套外框 →
在 `src/App.tsx` 的三栏布局里放进去。数据若来自 Prometheus，
在 `server/metrics.mjs` 里加查询与归一化，并补一条 `server/metrics.test.mjs` 用例。

`docs/ret2shell-integration.md` 是平台侧接口的逐行考证笔记
（含文件与行号），改动对接逻辑前值得先读。

---

## 7. 降级行为

数据源全部不可达时，进程不会退出，每个面板各自显示空状态而不是报错页面 ——
投屏中途 Grafana 抖动一下，不应该让整块屏变成错误页。
右上角三盏状态灯分别对应事件推送、集群指标、看板链路。

![数据源不可达时的状态](docs/offline-state.png)

客户端与服务端各有一层应用层心跳（浏览器看不到 WebSocket 协议级的 Ping/Pong），
任一侧失联都会自动重连；事件中继 30s 收不到任何消息即判定半开连接并重建。
