# Ret2Shell 外部看板接入契约（只读 / 游戏 token）

> 本文档面向**独立于本仓库构建体系的外部 Node.js 看板服务**（例如 `situation-board/`），
> 目标是给出"照抄即可对接"的精确契约：URL、查询参数、线上 JSON 字段名、鉴权要求。
>
> 所有结论均来自源码逐行核对，关键处附 `文件:行号`。凡源码中不确定的地方都显式标注"存疑"。
>
> 核对基线：axum 0.8.9（`Cargo.lock:557-558`）、sea-orm 2.0.3（`Cargo.lock:5284-5285`）。

---

## 0. 先看结论（TL;DR）

| 问题 | 结论 |
| --- | --- |
| 游戏 token 能做什么？ | **只能订阅 WebSocket 事件流**（`/api/event/connect?game_id=&token=`）。**没有任何一个 HTTP 路由读取它**。 |
| 能否只用游戏 token 读排行榜 / 统计？ | **不能**。HTTP 侧 token 完全不被识别，匿名等同于"无任何权限"。 |
| 排行榜 `GET /game/{game}/team` 要鉴权吗？ | **不要**，匿名可读（返回脱敏后的 `team::Model`，`token` 字段为 `null`）。 |
| 统计 `GET /game/{game}/statistics` 要鉴权吗？ | **要，且必须"比赛管理员"**（`Permission::Game` + 在该 game 的 `admins` 列表里）。 |
| 题目列表 `GET /game/{game}/challenge` 要鉴权吗？ | **要**：登录用户 + `Basic` + `Verified` 权限 + 满足 `game_access_required`。 |
| 响应会被加密 / 编码吗？ | **不会**。`codec::encrypt_stream_codec` 只在**请求体** `Content-Type: application/x-ret2stream` 时解码请求，不碰响应；且该开关纯属前端本地偏好（见 §4.3）。 |
| 登录态用什么传？ | 只有 `Authorization` 头（`Bearer <JWT>` 或 `Basic base64(account:password)`）。**服务端全仓库没有任何 Cookie 逻辑**。 |
| WS 消息里有 `game_id` 吗？ | **没有**。只发送序列化后的 `Event` 枚举本身（`crates/event/src/lib.rs:63`）。 |
| WS 事件外层键名是什么？ | **snake_case**：`{"submission":{...}}`、`{"challenge":{...}}`、`{"game":{...}}`、`{"chat":{...}}`、`{"devops":{...}}`。**不是** `{"Submission":...}`（见 §1.2，这一条最容易踩坑）。 |

---

## 1. 实时事件推送（WebSocket）

### 1.1 端点与鉴权

**路径拼接**

```
{scheme}://{external_domain}{api_base_path}/event/connect
```

- `api_base_path` 来自配置 `[server] api_base_path`（`crates/config/src/server.rs:42`），
  服务器用 `.nest(api_base_path, api_router)` 挂载（`crates/server/src/routes/mod.rs:59,63`）；
  模板默认 `/api`（`config/config.sample.toml:113`、`config/config.sample.toml:115-116`）。
- `event` 子路由挂在 API 路由下（`crates/server/src/routes/mod.rs:89`），
  其内部只有一条 `/connect`（`crates/server/src/routes/event/mod.rs:18`）。
- 所以完整路径是 **`{base}/api/event/connect`**。
- ⚠️ `api_base_path` **不是环境变量**，它只在 `config.toml` 里（`crates/config/src/lib.rs:78,84-118`
  在 `./config/`、`~/.config/ret2shell/`、`/etc/ret2shell/` 中找 `config.toml`）。
  外部看板必须自己配置该前缀（`RET2SHELL_API_BASE`）。
- WS 用 `ws://` 还是 `wss://` 跟随 `external_https`（`crates/config/src/server.rs:39-40,92-98`）。
  本仓库的 `situation-board/server/events.mjs:315` 用 `baseUrl.replace(/^http/, "ws")` 推导，是可行的。

**查询参数**（`crates/server/src/routes/event/mod.rs:21-26`）

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `game_id` | `i64` | ✅ | 比赛 ID。**缺失或非整数 → axum `Query` 反序列化失败 → 400**（`ConnectQuery` 无 `Option`）。 |
| `token` | `String` | ✅ | 比赛 token，与 `game.token` 字符串**全等**比较。 |
| `client` | `Option<String>` | ❌ | 仅用于日志与 `/game/{id}/device` 展示；默认 `"Unspecified v0.0.0"`。 |

**鉴权规则**（`crates/server/src/routes/event/mod.rs:38-64`）

```rust
let game = game::get(&db.conn, game_id).await?;
if let Some(game) = game && game.token.is_some_and(|t| t == token) {
  ... return Ok(ws.on_upgrade(...));
}
warn!(...);
Err(ResponseError::Forbidden("permission denied".to_owned()))
```

逐条：

1. game 不存在 → `game::get` 返回 `Ok(None)`，`if let` 不成立 → 走到 403。
2. game 存在但 `token == None`（从未生成过）→ `is_some_and` 为 false → 403。
3. token 不匹配 → 403，响应体为 `text/plain` 的 `permission denied`
   （`crates/server/src/traits.rs:135,465-469`）。
4. **该 token 与登录用户无关**：整条链路不读 `Authorization`，也不出现 `Permission` 检查。
   换言之：谁拿到比赛 token，谁就能收到该比赛的全部事件流。它等价于一把"只读事件流密钥"。
5. 失败尝试会打 `warn!` 日志（`mod.rs:59-63`），但**没有**失败次数限制 / 封禁逻辑。
6. 比赛 token 从哪来：`game.token`，由管理员重建（`POST /api/game/{game}/token` →
   `nanoid::nanoid!()`，`crates/server/src/routes/game/admin.rs:42-57`），
   或建赛时自动生成（`crates/server/src/routes/game/core.rs:273`）。
   非管理员读 `GET /api/game/{game}` 时该字段被抹为 `null`（§3.d），所以**必须由管理员提供**。

**其它影响该连接的行为**

- 全部 API 路由上挂了速率限制 `GovernorLayer`（`crates/server/src/routes/mod.rs:141-166`），
  默认 `burst_limit = 32`、`burst_restore_rate = 500`ms，key 取客户端 IP
  （`ProxiedIpExtractor`，优先 `x-forwarded-for` → `x-real-ip` → `forwarded` → socket，
  `crates/server/src/middleware/forwarded.rs:27-59,292-298,343-350`）。
  频繁重连要退避，否则会被 429（`use_headers()` 会返回 `X-RateLimit-*` 头）。
- 连接建立后服务端**不校验 Origin**，浏览器跨域限制对 WS 握手不适用；Node 端无 Origin。
- 服务端不主动下发"欢迎帧"或序列号，也没有重放/断点续传：**错过的事件永久丢失**，
  因此看板必须有 HTTP 轮询兜底（见 §5）。

### 1.2 消息载荷：**只有 `Event`，没有 `game_id`，且外层键是 snake_case**

关键代码（`crates/event/src/lib.rs:57-74`）：

```rust
while let Ok(event) = rx.recv().await {
  match event {
    Broadcast::Publish(event) => {
      if event.game_id != id { continue; }
      let message = match serde_json::to_string(&event.event).ok() { ... };
      match sink.send(Message::Text(message.into())).await { ... }
```

- 入参 `event` 是 `Box<EventContainer>`；`EventContainer` 定义在
  `crates/event/src/events.rs:101-105`，字段为 `game_id` 与 `event`。
  **代码只序列化 `event.event`，所以线上消息里既没有 `game_id`，也没有任何外层包装。**
  比赛过滤是在服务端完成的：只把 `event.game_id == <本连接 game_id>` 的消息发给你
  （`lib.rs:60-62`）。
- `Event` 枚举**带 `#[serde(rename_all = "snake_case")]`**（`crates/event/src/events.rs:91-99`），
  因此**变体名是小写的**：

```rust
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
  Challenge(Box<ChallengeEvent>),
  Submission(Box<SubmissionEvent>),
  Game(Box<GameEvent>),
  Chat(Box<ChatEvent>),
  Devops(Box<DevopsEvent>),
}
```

- 变体都是 `Box<Struct>` 的**新类型变体**，serde 默认采用外部标记（externally tagged）表示，
  所以形状是 `{"<变体名>": { ...结构体字段... }}`。
- 综合起来，五种消息的**顶层键**分别是
  **`challenge` / `submission` / `game` / `chat` / `devops`**。
- ⚠️ 任务书里假设的 `{"Submission": {...}}` 与源码不符；`crates/event/src/lib.rs:63` +
  `events.rs:92` 两处合起来决定了必须是小写。**当前 `situation-board/server/events.mjs:99-189`
  的 `switch (variant)` 用的是 `"Submission"` 等大写键，会全部落到 `default: return null`，
  该 bug 必须修。**
- 注意"变体名"与"结构体内的同名字段"会叠在一起，例如
  `{"challenge":{"challenge":{...题目模型...},"operator":{...},"event_type":"up"}}`。

**心跳（Ping 帧，10 秒）**

- `EventManager::cry()`：`self.tx.send(Broadcast::Heartbeat)` 后 `sleep(10s)` 循环
  （`crates/event/src/lib.rs:96-101`）。
- 收到 `Broadcast::Heartbeat` 时向 WS 发 **`Message::Ping(Bytes::new())`**
  （`crates/event/src/lib.rs:75-81`）。
- 真的在跑：`crates/server/src/worker/event.rs:11-15` 在启动事件 worker 时
  `tokio::spawn(async move { saki.cry().await })`；该 worker 由事件服务初始化路径调用。
- ⚠️ **浏览器 WebSocket API 看不到 Ping/Pong 帧**，所以纯前端方案无法据此判定存活；
  外部看板必须在**服务端**（Node `ws` 可以收到 `ping` / `pong` 事件）实现存活超时。
  `situation-board/server/events.mjs:348-386` 的做法（30s 无活动即 `terminate()` 重连）是正确方向。
- Node 端也可以主动 `ws.ping()`：服务端读循环是
  `while stream.next().await.is_some() { continue; }`（`crates/event/src/lib.rs:51-55`），
  tungstenite 会自动回 Pong，可以当作双向探活。

### 1.3 每个变体的精确 JSON 形状

字段名一律等于 Rust 字段名（结构体上没有 `rename_all`），枚举值一律 snake_case。

#### 1.3.1 `challenge`（`ChallengeEvent`，`events.rs:4-17`）

```json
{
  "challenge": {
    "challenge": { /* challenge::Model，见 §2.3；含 content/bucket */ },
    "operator":  { /* user::Model，见 §2.2；无 password */ },
    "event_type": "up" | "down" | "new_hint"
  }
}
```

- `ChallengeEventType` 带 `rename_all = "snake_case"`（`events.rs:5-10`）：
  `Up → "up"`、`Down → "down"`、`NewHint → "new_hint"`。
- 产生点：题目上线/下线（`crates/server/src/routes/game/challenge/resource.rs:362,417`）、
  新增提示（`.../hint.rs:191`）。

#### 1.3.2 `submission`（`SubmissionEvent`，`events.rs:19-43`）

```json
{
  "submission": {
    "submission": { /* submission::Model，见 §2.4 */ },
    "blood_state": 1,
    "milestones": [ /* challenge_milestone::Model[]，见 §2.5 */ ],
    "operator":   { /* user::Model */ },
    "team":       { /* team::Model | null */ },
    "challenge":  { /* challenge::Model */ },
    "peer_team":  null,
    "reason":     null,
    "event_type": "correct" | "cheated" | "too_quick"
  }
}
```

- `SubmissionEventType` snake_case（`events.rs:20-25`）：`Correct → "correct"`、
  `Cheated → "cheated"`、`TooQuick → "too_quick"`。
- `blood_state`：仅当队伍是"排名可见"的队伍（非 hidden）且这是该题第 1/2/3 个解时给出
  **`1` / `2` / `3`**，否则 `null`
  （`crates/server/src/worker/game.rs:448-453`：`(ranked <= 3).then_some(ranked as i32)`）。
  一血判定：`blood_state === 1`。
- `milestones`：本次解题**新达成**的里程碑数组，非首次正确提交时为空数组 `[]`
  （字段带 `#[serde(default)]`，`events.rs:35-36`；计算见
  `worker/game.rs:489-521`）。元素就是完整的 `challenge_milestone::Model`。
- `peer_team` / `reason`：只在 `event_type === "cheated"` 时有值
  （`worker/game.rs:553-593`）。
- `event_type === "too_quick"` 时 `operator` 是**残缺的** `user::Model`
  （只填 `id/account/nickname`，其余为默认值：`permissions: []`、`hidden: false` 等），
  见 `crates/server/src/routes/game/challenge/submission.rs:138-156`。看板不要假设它字段齐全。
- ⚠️ **隐私提示**：`submission::Model` 未脱敏，`content` 字段就是选手提交的**原始 flag 字符串**，
  `result` 是判题结果文本。看板若在公网展示，注意别把它渲染出去。
- `team` 在 `too_quick` 分支可能为 `null`（尚未组队就提交）。

#### 1.3.3 `game`（`GameEvent`，`events.rs:45-58`）

```json
{
  "game": {
    "operator":   { /* user::Model */ },
    "event_type": "freeze" | "unfreeze" | "new_notification",
    "message":    "任意文本"
  }
}
```

- `GameEventType` snake_case（`events.rs:46-51`）：`Freeze`、`Unfreeze`、`NewNotification`
  → `"freeze"` / `"unfreeze"` / `"new_notification"`。
- 产生点：比赛生命周期（`crates/server/src/routes/game/core.rs:336`）、
  公告（`.../notification/mod.rs:74`）。
- `message` 是**必填字符串**，不会是 `null`。

#### 1.3.4 `chat`（`ChatEvent`，`events.rs:60-73`）

```json
{
  "chat": {
    "operator":   { /* user::Model */ },
    "team":       { /* team::Model */ },
    "challenge":  { /* challenge::Model */ },
    "event_type": "message",
    "content":    "聊天正文"
  }
}
```

- `ChatEventType` 只有一个变体（`events.rs:61-64`）：`Message → "message"`。
- `team` 与 `challenge` **都是必填**（非 `Option`），不会缺。
- 产生点：`crates/server/src/routes/game/chat/mod.rs:216`。

#### 1.3.5 `devops`（`DevopsEvent`，`events.rs:75-89`）

```json
{
  "devops": {
    "event_type": "cluster_overloaded" | "cluster_recovered" | "server_panic",
    "running":    12,
    "pending":    3,
    "message":    null
  }
}
```

- `DevopsEventType` snake_case（`events.rs:76-81`）。
- `running` / `pending` / `message` 都是 `Option`：**可能为 `null`，也可能整个键存在但为 null**
  （serde 默认对 `Option` 序列化为 `null`，不会省略）。
- 产生点：`crates/server/src/lib.rs:200,221`、`crates/server/src/routes/cluster/mod.rs:83,97`。
  ⚠️ 这两个事件是**平台级**的，但经 `EventContainer.game_id` 过滤，只有在它们被投递时
  `game_id` 恰等于你的比赛时才会收到。**不能把 `devops` 当作全局集群监控的稳定来源**
  （`GameEvent` / `DevopsEvent` 的 `game_id` 由产生点决定，看板不要假设频率）。

---

## 2. 内嵌模型字段名（线上 serde 名）

通用规则：

- **SeaORM 实体的 serde 字段名 = Rust 字段名**（全部 snake_case，无重命名）。
- `DateTime<Utc>` 凡带 `#[serde(with = "ts_seconds")]` 的，线上是 **UNIX 秒整数**（10 位）；
  带 `ts_seconds_option` 的 `Option<DateTime>` 为 **整数秒或 `null`**。
- newtype 包装结构体（`Admins(Vec<i64>)`、`Permissions(Vec<Permission>)`、
  `PrerequisiteList(Vec<i64>)`、`TagList(Vec<Tag>)` 等）serde 默认按**透明**处理，
  即序列化为**裸数组**，不会出现 `{"0":[...]}` 这种形状。
- 用 `serde_repr` 的枚举（`team::State`、`HostType`、`Permission`）序列化为**整数**。

### 2.1 `team::Model`（`crates/database/src/entities/team.rs:63-95`）

| JSON 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number(i64) | 队伍 ID |
| `name` | string | 队名 |
| `game_id` | number(i64) | 所属比赛 |
| `token` | string \| null | **队伍**加入 token；非管理员视图恒为 `null`（`desensitize`，`team.rs:89-94`） |
| `state` | number | `0=Banned, 1=Pending, 2=Hidden, 3=Passed`（`team.rs:32-40`，`Serialize_repr`） |
| `institute_id` | number \| null | 单位 ID |
| `score` | number(i32) | 总分（含 extra/里程碑奖励，见 `team::calc_score`） |
| `history` | array | 分数变更历史，见下 |
| `last_active_at` | number | **UNIX 秒** |
| `tag` | string \| null | 队伍标签 |

`history` 元素（`TeamScoreHistory`，`team.rs:42-49`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `score` | number | 变更后的总分 |
| `changed_at` | number | **UNIX 秒** |
| `challenge_id` | number \| null | 触发本次变更的题目；**里程碑/人工加分时为 null** |
| `blood_state` | number \| null | 1/2/3 或 null |

> ⚠️ `history.length` **不等于解题数**：里程碑奖励、人工 extra 也会 push 一条记录
> （`worker/game.rs:480-485`）。若要"解题数"，请改用队伍解题列表接口（§3.e）。

> ⚠️ **`team::Model` 没有 `institute_name`**。只有 `team::ExModel`
> （`team.rs:97-112`，由 `GET /game/{game}/team/{team}?ex=true` 返回）
> 以及 `team::get_page_ex` 才有 `institute_name` / `game_name`。
> 当前 `situation-board/server/ret2shell.mjs:162` 读 `raw.institute_name`
> **在记分牌接口上永远是 null**；应改为通过 `institute_id` 去
> `GET /api/account/institute`（匿名可用，见 §3.f）做本地映射。

### 2.2 `user::Model`（`crates/database/src/entities/user.rs:40-77`）

| JSON 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number(i64) | |
| `registered_at` | number | **UNIX 秒** |
| `account` | string | 账号 |
| `nickname` | string | 昵称 |
| ~~`password`~~ | — | **`#[serde(skip_serializing)]`（`user.rs:54-55`）→ 线上永不出现该键** |
| `email` | string \| null | ⚠️ 未脱敏时**会出现明文邮箱**（事件里的 `operator` 就是未脱敏的） |
| `description` | string \| null | |
| `avatar` | string \| null | |
| `institute_id` | number \| null | |
| `permissions` | number[] | `Permission` 的整数编号数组，见下 |
| `hidden` | boolean | |
| `banned` | boolean | |

`Permission` 整数编号（`user.rs:20-35`，`Serialize_repr` 按声明顺序编号）：
`Basic=0, Verified=1, Calendar=2, Wiki=3, Bulletin=4, Game=5, Host=6, User=7, Statistics=8, DevOps=9`。

`User::desensitize()`（`user.rs:69-77`）把 `password` 与 `email` 置 `None`；
但 `password` 本来就不序列化，所以"脱敏"在线上唯一可见效果是 **`email: null`**。

### 2.3 `challenge::Model`（`crates/database/src/entities/challenge.rs:84-135`）

| JSON 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number(i64) | |
| `name` | string | |
| `updated_at` | number | **UNIX 秒** |
| `content` | string \| null | 题面 Markdown |
| `hidden` | boolean | |
| `game_id` | number(i64) | |
| `tag` | `{name, primary}[]` | **平台没有 category 字段**，分类约定取 `primary === true` 的那个 tag |
| `score_rule` | `{initial, minimum, decay}` | 三个 i32 |
| `score` | number(i32) | 当前动态分值 |
| `bucket` | string \| null | 内部存储名；`desensitize()` 会置 null（`challenge.rs:137-144`） |
| `ref_id` | number \| null | 复制来源题目 |
| `release_at` | number \| null | **UNIX 秒**（`ts_seconds_option`） |
| `archive_at` | number \| null | **UNIX 秒** |
| `prerequisites` | number[] | 前置题目 ID 列表 |
| `unlock_limit` | number(i32) | 需解出的前置数量，`0` = 全部 |
| `avatar` | string \| null | |

> **存疑（需实测）**：题目**列表**接口走 `challenge::get_list`，其 SQL 是
> `select_only().columns(Column::iter().filter(|c| !matches!(c, Column::Content | Column::Bucket)))`
> （`challenge.rs:279-290`）——`content` 与 `bucket` **没有被 SELECT**。
> 而 serde 的 `Model` 序列化仍会输出这两个键。
> 前端 TS 类型把二者声明为必在（`web/src/lib/models/challenge.ts:7,13`），
> 因此实际线上极可能是 `"content": null, "bucket": null`；
> 但 SeaORM 对"缺失列"的填充行为我无法在本仓库内证实（`into_model()` 的部分列行为），
> 请以一次真实 `curl` 结果为准。**事件里的 `challenge` 是全字段模型**（含 `content`），
> 这一点是确定的。

### 2.4 `submission::Model` / `ExModel`（`crates/database/src/entities/submission.rs:11-61`）

`Model`（HTTP 与 WS 事件里 `submission` 字段用的就是它）：

| JSON 字段 | 类型 |
| --- | --- |
| `id` | number(i64) |
| `created_at` | number（**UNIX 秒**） |
| `user_id` | number(i64) |
| `challenge_id` | number(i64) |
| `team_id` | number \| null |
| `content` | string \| null（提交的原始 flag） |
| `solved` | boolean \| null（判题中为 null） |
| `result` | string \| null |

`ExModel` 额外字段（`submission.rs:37-52`）：
`user_name`、`challenge_name`、`team_name`、`score`（= 该题当前分，由
`sql.column_as(challenge::Column::Score, "score")` 注入，`submission.rs:196,261`）。

**"脱敏"（Desensitized）的确切含义**——仓库里没有 `Desensitized` 类型，
只有三个 `desensitize()`：

1. `submission::Model::desensitize()`：**只清 `content`**（`submission.rs:28-35`）。
2. `submission::ExModel::desensitize()`：**只清 `content`**（`submission.rs:54-61`）。
3. `submission::get_list` / `get_list_ex` 的 `with_content = false`：清 **`content` 和 `result`**
   （`submission.rs:197-213, 263-278`）。

外部看板能拿到的解题列表（§3.e）用的是第 3 种：`content: null, result: null`，
其余字段（含 `score`、`user_name`、`team_name`）都在。

### 2.5 `challenge_milestone::Model`（`crates/database/src/entities/challenge_milestone.rs:15-57`）

| JSON 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number(i64) | |
| `created_at` | number | **UNIX 秒** |
| `updated_at` | number | **UNIX 秒** |
| `game_id` | number(i64) | |
| `prerequisites` | number[] | 前置题目 ID |
| `unlock_limit` | number(i32) | `0` = 全部前置都需解出；正数则封顶到 `prerequisites.len()` |
| `avatar` | string \| null | |
| `bonus_score` | number(i32) | 达成后加的静态分 |
| `name` | string | |
| `description` | string | |

达成判定：`prerequisites` 非空，且已解出的前置数 ≥ `required_prerequisite_count(unlock_limit, total)`
（`challenge_milestone.rs:154-179`）。

### 2.6 `game::Model`（`crates/database/src/entities/game.rs:179-240`）

| JSON 字段 | 类型 | 备注 |
| --- | --- | --- |
| `id` | number(i64) | |
| `updated_at` | number | 秒 |
| `name` / `brief` | string | |
| `introduction_id` | number \| null | |
| `start_at` / `end_at` / `register_at` / `archive_at` | number | **UNIX 秒** |
| `hidden` / `offline` / `frozen` | boolean | |
| `host_type` | number | `0=Training, 1=Game`（`game.rs:20-40`） |
| `team_size` | number(i32) | |
| `env_limit` | number \| null | |
| `access_policy` | `{restrict: bool, institutes: number[], sync: number}` | `game.rs:42-55` |
| `archive_policy` | `{challenge: {show_answer: bool, show_hints: bool}}` | |
| `hammer_policy` | `{enabled: bool, outer_label: string\|null, outer_url: string\|null}` | |
| `cover` / `logo` | string \| null | |
| `enable_audit` / `can_register_after_started` | boolean | |
| `award_rate` | number(i32) | |
| `award_rates` | number[] \| null | |
| `admins` | number[] | 管理员 user id |
| `weight` | number(i32) | |
| `bucket` | string \| null | 非管理员视图为 `null` |
| `token` | string \| null | **非管理员视图为 `null`** |
| `timeline_presets` | `[{label, start_at, end_at}]` \| null | 时间为秒 |
| `node_selector` / `traffic` / `lifecycle` | string \| null | 非管理员视图为 `null` |

`desensitize()` 精确抹掉 5 个字段（`game.rs:242-252`）：
**`bucket`、`token`、`node_selector`、`traffic`、`lifecycle` → `null`**。
注意 `admins` 与 `access_policy` **不会被脱敏**（公开接口能看到管理员 ID）。

---

## 3. 只读 HTTP 接口与权限

### 3.0 路由层级与 `route_layer` 语义（理解权限矩阵的前提）

axum 的 `route_layer` **只作用于"调用时已经注册的路由"**，之后 `.route()` / `.nest()`
新增的路由**不会**被套上该中间件。官方文档原文（axum 0.8.9 `Router::route_layer`）：

> Note that the middleware is only applied to existing routes. So you have to first add your
> routes (and / or fallback) and then call `route_layer` afterwards. Additional routes added
> after `route_layer` is called will not have the middleware added.

这条规则解释了本仓库里大量"看似该受保护、实际是公开"的路由。下文所有权限结论都用它推导。

全局中间件链（所有 API 路由都会经过，`crates/server/src/routes/mod.rs:84-139`）：
`ip_record` → `extract_user_info` → `create_auth_header_by_user_agent`，然后 `layer` 上的
`encrypt_stream_codec`（请求体）与 `CorsLayer`（`mod.rs:64-78`）。

- `extract_user_info` **没有 `Authorization` 头时不报错**：走
  `None => (Token::default(), ...)`（`crates/server/src/middleware/auth.rs:217-225`），
  `Token::default()` 的 `id = 0`、`permissions = []`。
- 因此"匿名"= `token.id == 0`。

三个关键守卫：

- `permission_required_all!(P...)`（`auth.rs:358-380`）：
  `token.id <= 0` → **401** `please login first`；权限不足 → **403** `permission denied`。
- `game_admin_required`（`auth.rs:432-445`）：
  `token.id <= 0` → 401；否则要求
  `token.permissions.contains(Game) && game.admins.contains(token.id)` → 否则 403。
- `game_access_required`（`auth.rs:447-479`）：登录后依次——
  管理员放行；`game.hidden` → 403；`host_type == Training` → 放行；
  `archive_at < now`（已归档）→ 放行；否则要求"本人属于该比赛的一支**非 Banned** 队伍"，
  不满足 → 403。
- `challenge_access_required`（`auth.rs:481-511`）：登录 → 校验 `challenge.game_id`
  → 管理员放行 → `hidden/frozen/未 release` → 403 →
  `start_at > now` → **412** → 再走 `extract_team!`（进行中的比赛必须已组队且
  `state != Banned/Pending`，否则 403）。

统一错误响应体是 **`text/plain` 的纯文本**（`crates/server/src/traits.rs:465-469`），
不是 JSON——外部看板解析错误时别 `response.json()`。

> 关于 `/game/{game}/solve` 的匿名行为（`crates/server/src/routes/game/participant.rs:19-50`）：
> 该处理器**没有** `token.id <= 0` 的显式检查，唯一的门槛是 `extract_team!`
> （`crates/server/src/middleware/data.rs:152-185`）：
> 当 `game.in_progress()` 且请求者不是管理员、又没有队伍时，返回 403 `please take part in first`；
> 比赛不在进行中时 `extract_team!` 直接返回 `None` 而不报错，
> 于是匿名请求会拿到 **200 + 空数组**（查询条件退化成 `user_id = 0`）。
> 这一行为容易被误当成"公开接口"，实际它只对自己的数据有意义。

### 3.1 权限矩阵

图例：`匿名` = 无任何凭证；`用户` = 任意已登录且拥有 `Basic+Verified` 的账号；
`选手` = 该比赛内 `game_access_required` 通过；`比赛管理员` = `Permission::Game` + 在 `admins` 内；
`游戏 token` = URL 里的比赛 token。

| 接口 | 方法 | 匿名 | 用户 | 选手 | 比赛管理员 | 游戏 token |
| --- | --- | :-: | :-: | :-: | :-: | :-: |
| `/game` | GET | ✅ | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}` | GET | ✅（脱敏） | ✅（脱敏） | ✅（脱敏） | ✅（全字段） | ❌ |
| `/game/{game}/team` | GET | ✅（脱敏） | ✅ | ✅ | ✅（含队伍 token） | ❌ |
| `/game/{game}/team/{team}` | GET | ✅（脱敏） | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/team/{team}/rank` | GET | ✅ | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/team/{team}/member` | GET | ✅（邮箱置 null） | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/team/{team}/solve` | GET | ✅（无 content/result） | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/team/{team}/extra` | GET | ✅（`hint_id` 置 null） | ✅ | ✅ | ✅ | ❌ |
| `/account/institute` | GET | ✅（`token` 置 null） | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/challenge` | GET | ❌ 401 | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/milestone` | GET | ❌ 401 | ✅ | ✅ | ✅ | ❌ |
| `/game/{game}/solve` | GET | ⚠️ 进行中→403，否则 200 `[]` | ⚠️ 需本方队伍 | ✅ | ✅ | ❌ |
| `/game/{game}/statistics` | GET | ❌ 401 | ❌ 403 | ❌ 403 | ✅ | ❌ |
| `/game/{game}/statistics/export` | GET | ❌ 401 | ❌ 403 | ❌ 403 | ✅ | ❌ |
| `/game/{game}/submission` | GET | ❌ 401 | ❌ 403 | ❌ 403 | ✅ | ❌ |
| `/game/{game}/device` | GET | ❌ 401 | ❌ 403 | ❌ 403 | ✅ | ❌ |
| `/game/{game}/token` | POST | ❌ 401 | ❌ 403 | ❌ 403 | ✅ | ❌ |
| `/game` | POST | ❌ 401 | ❌ 403 | ❌ 403 | ❌（需 `Host`） | ❌ |
| `/event/connect` | WS | ❌ 403 | ❌ 403 | ❌ 403 | ❌ 403 | ✅ |

**"只用游戏 token（无会话/JWT）能否读队伍列表与统计？"——不能，两者都不能。**
理由：

- 全仓库唯一比较比赛 token 的地方是 `crates/server/src/routes/event/mod.rs:40`（WS 查询参数）。
  HTTP 中间件 `extract_user_info` 只看 `Authorization` 头（`auth.rs:197-225`）。
- 因此携带游戏 token 的普通 HTTP 请求与"匿名请求"完全等价：
  `/team` 能读（但那是**本身公开**，与 token 无关），`/statistics` 返回 **401**。

#### 逐条路由的推导依据（可复核）

**a. `GET /api/game/{game}/team` —— 记分牌，匿名可读**

- 路由：`crates/server/src/routes/game/team/mod.rs:48`（`.route("/", get(get_team_list))`）。
- 该处上方的 `route_layer(permission_required_all!(Basic, Verified))` 在 **line 44**，
  而 GET 路由在 **line 48** 才注册 → **不受该守卫约束**（axum 语义见 §3.0）。
  被守卫真正覆盖的是 `POST/PATCH /team`（line 43）与 `/team/self`（line 33）。
- 父级 `game/mod.rs` 的 `game_admin_required` 在 **line 115**，而 `team` 分支在
  **line 120** 才 `.nest` → 也不受其约束。
- 覆盖它的只有 `prepare_team_info`（`game/mod.rs:126-129`）与
  `prepare_data!(game, true, id, name)`（`game/mod.rs:130-133`）——两者都不鉴权，
  只把队伍/game 塞进 Extension。
- 处理器（`team/mod.rs:267-299`）：
  - 非管理员若请求 `min_state < Hidden(2)`，会被强制提升为 `Hidden`（`team/mod.rs:271-280`）。
  - 非管理员返回 `teams.map(desensitize)`（`token: null`）（`team/mod.rs:293-297`）。
  - `ok_or(NotFound)` 等错误路径不适用于该分支。
- **响应**：`Json((teams, total))` → **JSON 二元组数组** `[ [...team::Model...], 15 ]`
  （`team/mod.rs:298`）。

**查询参数**（`TeamListQuery`，`team/mod.rs:256-265`）：

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `page` | u64 | 1（`page()`，`utility/pagination.rs:9-11`） | 1-based |
| `page_size` | u64 | 15（`DEFAULT_PAGE_SIZE`），上限 **100**（`pagination.rs:3-14`） | clamp |
| `order` | string | 无 | **列名**，如 `"score"` / `"id"` / `"last_active_at"`；非法列名 → 500（`Column::from_str` 失败被 map 成 DbErr，`team.rs:330-338`） |
| `asc` | bool | `true` | `order` 为空时只有 `last_active_at ASC` |
| `filter` | string | 无 | 模糊匹配 `id` / `state` / `name`(lower like) / **`token`**(like)（`team.rs:383-396`） |
| `institute_id` | i64 | 无 | 精确过滤 |
| `min_state` | 数字 | `Passed(3)` | `State >= min_state`；非管理员且 < 2 时强制为 2 |

**排序在服务端完成**：SQL 先 `ORDER BY <order> <asc|desc>`，**再追加**
`ORDER BY last_active_at ASC`（`team.rs:330-339`）。
**分页也在服务端**（`paginate(page_size)` + `fetch_page(page-1)`，`team.rs:340-343`）。
响应第二元素 `total` = **满足过滤条件的总数**（`num_items()`），可直接用来算总页数。

> 名次（rank）没有字段：方案要么用"按 score desc 的返回顺序 + page 偏移"自算，
> 要么对每队调 `GET /team/{team}/rank`（`team.rs:221-241` → `team::count_rank`，
> 返回一个裸整数 `Json(result)`，`team.rs:240`；并列时按 `last_active_at` 更早者优先，
> 见 `team.rs:460-481`）。注意该接口对 `state < Hidden` 的队伍返回 **412**。

**b. `GET /api/game/{game}/statistics` —— 需要比赛管理员**

- 路由注册在 `game/mod.rs:108-113`（`.nest("/statistics", ...)`），
  而 `route_layer(game_admin_required)` 在 **line 115** → **覆盖它**（注册在其之前）。
- 所以匿名 → **401**，普通登录用户 → **403**。
- 前端也把它放在管理员路由下（`web/src/routes/routes.ts:127-130`，
  路径 `/games/:game/admin/statistics`），与源码一致。
- **查询参数**（`GameStatisticsQuery`，`statistics.rs:29-33`）：
  `training: Option<bool>`（默认 `true`）、`institute: Option<i64>`（无默认）。
- **响应**（`GameStatistics`，`statistics.rs:16-27`），字段全部 snake_case：

```json
{
  "total_players": 300,
  "institute_players": { "1": 120, "2": 180 },
  "total_teams": 66,
  "total_passed_teams": 60,
  "institute_teams": { "1": 30, "2": 36 },
  "total_submissions": 4200,
  "total_solves": 900,
  "challenge_submissions": { "7": 210, "8": 130 },
  "challenge_solves": { "7": 40, "8": 30 }
}
```

  ⚠️ **外层的键是"数字的字符串形式"**：serde 对 `HashMap<i64, u64>` 会先转成 string 键
  （JSON 对象键必须是字符串）。解析时用 `Number(key)` 还原。
  另注意 `total_teams` 用的是 `State::Banned` 作为下限（`statistics.rs:49-50`），
  即**含 Pending/Hidden 的全部队伍**；`total_passed_teams` 才是 `Passed`。
- `GET /game/{game}/statistics/export`（同权限）返回
  `{statistics, scoreboard: [[team::Model, user::Model[]], ...], audits: [...ExModel]}`
  （`statistics.rs:138-143`）。看板一般不需要。

**c. `GET /api/game/{game}/challenge` —— 需要登录用户 + 选手资格**

- 路由 `crates/server/src/routes/game/challenge/mod.rs:40`，其所在 router 的最后两个
  `route_layer`（**line 116-123**）覆盖**该 router 内全部路由**（因为全部路由都注册在其之前）：
  `game_access_required` + `permission_required_all!(Basic, Verified)`。
- 因此：匿名 401；无 Verified 的用户 403；`game.hidden` 或进行中但未参赛 403。
- 父级 `game/mod.rs` 的 `game_admin_required`（line 115）不覆盖它（nest 在 line 118）。
- **查询参数**（`ChallengeQuery`，`resource.rs:35-39`）：`page`、`page_size`（均 `Option<u64>`）。
  - **两个都省略时**：走 `challenge::get_list`（无分页），响应是 `[challenges, 1]`
    —— 第二个元素**硬编码为 `1`，不是真实数量**（`resource.rs:52-65`）。
  - 只要给了任一个：走 `get_page`，`page_size` clamp 到 1..=100，`total` 是真实总数
    （`resource.rs:67-82`）。
  - **但 `total` 是按"管理员视角"统计的**（`num_items()` 在 `is_admin` 过滤下算出的，
    `challenge.rs:270-276`），非管理员拿到的数组还被额外按 `release_at` 过滤
    （`resource.rs:70-81`）。所以 **`total` 可能大于数组长度**，看板不要用它推页数上限。
- **隐藏/未放题数据的处理**：
  - `hidden = true` 的题目对非管理员**直接被 SQL 过滤掉**（`challenge.rs:286-288`）。
  - `release_at > now` 的题目对非管理员额外过滤（`resource.rs:60-62,77-79`）。
  - `game.start_at > now` 且非管理员 → **403** `game has not started`（`resource.rs:47-50`）。
  - 响应里 `content` / `bucket` 的取舍见 §2.3 的"存疑"。
- 单题 `GET /game/{game}/challenge/{id}`：非管理员返回 `challenge.desensitize()`
  （`bucket: null`），管理员返回全字段（`resource.rs:85-94`）。

**d. `GET /api/game/{game}` —— 匿名可读，但字段被抹**

- 路由 `crates/server/src/routes/game/core.rs:246-258`，注册位置 `game/mod.rs:125`，
  在 `game_admin_required`（line 115）**之后** → 不受其约束；
  仅受 `prepare_team_info` + `prepare_data!(game, true, id, name)` 约束。
- 逻辑：`game.hidden && !is_game_admin` → **404** `game not found`；
  管理员 → 全字段 `game::Model`；否则 → `game.desensitize()`
  （`bucket`/`token`/`node_selector`/`traffic`/`lifecycle` 全部 `null`）。
- **`{game}` 路径参数必须是数字 ID**：`prepare_data!` 用
  `get_path_param_i64!("game", params)` 解析，失败 → **412** `invalid game`
  （`middleware/data.rs:73-88,105`）。**不支持按名字取比赛**。
- 列比赛：`GET /api/game`（`core.rs:221-244`），匿名可用，参数
  `page`、`page_size`、`host_type`（0/1）、`weight`(i32)；
  响应 `[game::Model[], total]`，非管理员/host 会被过滤掉 `hidden` 的比赛
  （`core.rs:239`）。
  ⚠️ 处理器本身没有调 `desensitize`，但底层 `game::get_page` **已经先脱敏过了**
  （`crates/database/src/entities/game.rs:372-375`：`games.iter().map(|g| g.clone().desensitize())`），
  所以 **列表里的 `token`/`bucket`/`traffic` 等一律是 `null`**，即使对管理员也一样。
  排序固定为 `start_at DESC`（`game.rs:368`）。

**e. 参赛者 / 公开可见的解题列表**

| 目的 | 接口 | 权限 | 形状 |
| --- | --- | --- | --- |
| 某队全部解题 | `GET /game/{game}/team/{team}/solve` | **匿名 ✅** | `submission::ExModel[]`（无分页！`team/mod.rs:201-219` 调 `submission::get_list_ex(only_solved=true, with_content=false, ...)`），`content`/`result` 为 null |
| 自己在比赛中的解题 | `GET /game/{game}/solve` | 登录 | `submission::ExModel[]`（`participant.rs:19-50`；进行中比赛未参赛会 403） |
| 全场比赛提交（含 flag 原文） | `GET /game/{game}/submission` | 比赛管理员 | `[submission::ExModel[], total]`，参数 `page`/`page_size`（`admin.rs:83-106`，`get_page_ex(page, size, false, **true**, game_id, None, None, None, None)` → `with_content=true`） |
| 单位列表（用于把 `institute_id` 变名字） | `GET /account/institute` | **匿名 ✅** | `institute::Model[]`，`token: null`（`routes/account/institute.rs:32-49`） |

> ⚠️ `team/{team}/solve` **没有分页参数**，返回该队全部 solved 记录；
> 大比赛末期单队可能有几十条，注意体积。
> `get_list_ex` 内部在 `only_solved && !training` 时会按 `(challenge_id, team_id)`
> 去重（`submission.rs:244-252`），所以每队每题只有一条记录（最后一次），
> **`content` 始终为 null**——想拿 flag 原文只能走管理员接口或 WS 事件。
> 注意 `training` 参数在 `get_team_solves` 里传的是 `false`（`team/mod.rs:215`）。

### 3.2 时间字段与 `ts_seconds`

凡 §2 中标注"UNIX 秒"的字段，线上都是**整数秒**（如 `1735689600`）。
`chrono::serde::ts_seconds` 不做任何字符串化。看板统一 `value * 1000` 转 `Date`。
（`situation-board/server/ret2shell.mjs:14-25` 的 `toMillis` 已经兼容秒/毫秒/字符串三种，可用。）

---

## 4. 认证、CORS 与响应编码

### 4.1 认证头

`crates/server/src/middleware/auth.rs:186-225` 是唯一入口：

```rust
let auth_header = req.headers().get(header::AUTHORIZATION).and_then(|h| h.to_str().ok());
let method = token_str.split_whitespace().next();
let (token, token_tracker) = match method {
  Some("Bearer") => extract_bearer_token(&auth_config, cache, token_str).await?,
  Some("Basic")  => extract_basic_token(database, cache, token_str).await?,
  Some(_) => return Err(ResponseError::Unauthorized("unsupported auth method".to_owned())),
  None => (Token::default(), TokenTracker { ... }),
};
```

**结论：整个服务端只认 `Authorization` 头；没有任何 Cookie / session-id 机制**
（`grep -i cookie crates/server/src` 零命中）。所以任何形如
`Cookie: session=...` 的配置都是无效的（`.env.example:22` 的示例需删除）。

**方式一：`Authorization: Bearer <JWT>`（推荐用于长期看板）**

- JWT 是 HS256，密钥来自平台 auth 配置（`decode_token`，`auth.rs:42-55`）。
  claims（`auth.rs:26-33`）：`{id, account, nickname, permissions, exp}`，
  `permissions` 是整数数组，`exp` 是 UNIX 秒。
- **额外要求：token 必须仍在缓存里**。`extract_bearer_token` 先查
  `cache.at("token").exists(token)`，查不到就 `Token::default()`（`auth.rs:80-87`）
  ——即"签名合法但已登出/过期被清理"的 JWT 会退化成匿名（401）。
- 续期：若 `exp - now < auth_config.buffer_time`，响应会带 **`Set-Token`** 头，
  里面是新的 JWT（`auth.rs:236-275`）。**看板必须捕获该响应头并存下来**，
  否则 token 到期即失联。注意 `Set-Token` 不在 CORS 的 `expose_headers` 白名单里
  （`routes/mod.rs:69-78` 未设置 `expose_headers`），**浏览器侧 JS 读不到该头**，
  所以续期逻辑只能放在 BFF（Node）里做——这正好是当前架构。
- 怎么拿到 JWT：`POST /api/account/login`，body 为
  `{account, password, captcha_id, captcha_answer}`（`routes/account/mod.rs:289-295`）。
  若平台启用了验证码，**必须先 `GET /api/account/captcha` 再过验证码**
  （`routes/account/captcha.rs:24-46`）。响应体为空，JWT 在 **`Set-Token` 响应头**里
  （登录成功会触发 `renew_requested`，`mod.rs:340-349`）。
  成功条件：用户未 banned 且拥有 `Permission::Basic`；密码错误 5 次以上该账号冻结 30 分钟
  （**429**，`mod.rs:314-320`）。

**方式二：`Authorization: Basic base64(account:password)`（最简单的服务账号方案）**

- 实现见 `extract_basic_token`（`auth.rs:104-184`）：每次请求现查用户、验密码，
  `exp` 设为当前时刻（oneshot，不产生可续期 token）。
- 要求：用户存在、未 banned、`permissions` 含 `Basic`；密码正确。
- 失败上限同样是 5 次/30 分钟 → 429（`auth.rs:121-127`）。
- **权限完全取决于该用户的 `permissions` 与是否在 `game.admins` 里**，
  与 Bearer 等价。看板若只读排行榜，其实**根本不需要凭证**；
  若要读 `statistics`，则必须用"该比赛的管理员账号"。

> 对外部看板的建议：**匿名读排行榜 + 一个专用管理员账号（Basic 或 Bearer）只用来拉
> `statistics` / `challenge`**。不要把管理员凭证暴露给浏览器，全部留在 BFF。

### 4.2 CORS

`crates/server/src/routes/mod.rs:69-78`：

```rust
CorsLayer::new()
  .allow_headers(Any)
  .allow_methods(Any)
  .allow_origin(cors_origins.parse::<HeaderValue>().expect("invalid CORS origins"))
```

- `cors_origins` 来自 `[server] cors_origins`（`crates/config/src/server.rs:44`），
  模板里是 `'*'`（`config/config.sample.toml:114`），部署配置见
  `deploy/compose/config/config.toml`。
- ⚠️ 它是**单个 `HeaderValue`**，`.expect()` 会在配置非法时 panic；
  也就是说**只能配一个值**，不是逗号分隔列表（多值会 panic 或产生非法头）。
- 未调用 `allow_credentials(true)`：浏览器跨域**不会**带凭证，但因为用 `Authorization` 头
  （不是 Cookie），`allow_headers(Any)`（`Access-Control-Allow-Headers: *`）
  在非凭证模式下足以放行。
- 对看板的含义：
  - Node/BFF 侧请求**完全不受 CORS 约束**（无浏览器）；
  - 若把看板前端直接部署到不同 Origin（例如 `http://board.example`）并由浏览器直连平台，
    则必须让平台 `cors_origins` 配置成看板的 Origin，否则被浏览器拦截。
  - **当前架构（BFF 代理 + 同源前端）天然绕开该问题，推荐保持。**

### 4.3 `codec::encrypt_stream_codec` —— 响应不会被加密

`crates/server/src/middleware/codec.rs:56-87`，唯一逻辑：

```rust
if headers.get(CONTENT_TYPE).is_some_and(|s| s.eq("application/x-ret2stream")) {
  // 用内置 charset 的自定义 base64 解码 **请求体**，解完把 Content-Type 还原成
  // X-Original-Content-Type（默认 application/json），再交给下层
  Ok(next.run(new_req).await)
} else {
  Ok(next.run(req).await)   // 原样透传
}
```

逐条结论：

1. **它只解码请求体，不解码"请求体之外"的任何东西，也完全不改写响应**
   （函数返回的就是 `next.run(...)` 的响应，没有 Encoder 包在响应侧）。
   → **响应永远是明文 JSON**，普通 HTTP 客户端可以直接读。这是本任务最关键的非阻塞结论。
2. 触发条件有两个，缺一不可：
   - 请求 `Content-Type` **精确等于** `application/x-ret2stream`（`eq` 是字符串相等）；
   - 该请求有请求体（GET 没有）。
3. 开关是**客户端本地偏好**，不是服务端配置：TS 侧 `platformStore.enable_ret2codec`
   存在 localStorage（`web/src/lib/api/index.ts:42-70`，
   `web/src/lib/storage/platform.ts:14,27`）；服务端**没有任何** `ret2codec` 字样
   （全仓库 grep 仅命中 `web/` 与 i18n）。
4. 自定义 base64 表在 `codec.rs:22`；`X-Original-Content-Type` 缺省回退
   `application/json`（`codec.rs:64-68`）。
5. 对看板的含义：**所有 GET 请求不要带 `Content-Type: application/x-ret2stream`，
   也不要把 body 用该 charset 编码**，就可以完全无视这套 codec。
   （若将来要 POST，则必须：把 JSON → 用 `codec.rs:22` 的表做 base64 →
   `Content-Type: application/x-ret2stream` +
   `X-Original-Content-Type: application/json`。）

---

## 5. 外部看板最小可用接入方案

### 5.1 推荐架构

```
浏览器（大屏前端，同源）
      │  HTTP / WS（同源，无跨域问题）
      ▼
Node BFF（situation-board/server，外部独立服务）
      │  ① 匿名 HTTP 轮询排行榜 / 比赛详情
      │  ② 管理员凭证 HTTP 拉统计（可选）
      │  ③ 游戏 token 订阅 WS 事件流（长连接）
      ▼
Ret2Shell  {external_origin}{api_base_path}
```

**只需要两种凭证**：

| 凭证 | 用途 | 放哪 |
| --- | --- | --- |
| `RET2SHELL_GAME_TOKEN` | 仅仅用于 `/api/event/connect` 的 `token=` 查询参数 | BFF 环境变量，**绝不下发浏览器** |
| （可选）`Authorization: Bearer <JWT>` 或 `Basic <base64>` | 拉 `statistics` / `challenge` 时使用 | BFF 环境变量 |

### 5.2 具体做法

**① WS 订阅（实时，主链路）**

```
ws(s)://{external_domain}{api_base_path}/event/connect?game_id=1&token=<game_token>&client=situation-board/0.1.0
```

- 退避重连（1s → 30s 指数，抖动），并对**同 IP 的 32 次突发 / 2 req/s** 限流留余量。
- 收到文本帧即 `JSON.parse`，**按小写顶层键分派**：
  `submission` / `challenge` / `game` / `chat` / `devops`（§1.2、§1.3 有完整形状）。
- 存活判定：Node `ws` 监听 `ping` / `pong`（心跳 10s 一次），
  30s 无任何帧 → `terminate()` 后重连。
  也可以主动 `ws.ping()` 并用 `pong` 做双向探活。
- 断连期间的事件**不可恢复**，因此必须配合 ②。

**② HTTP 轮询（兜底 + 全量对齐）**

| 目标 | 请求 | 建议间隔 | 权限 |
| --- | --- | --- | --- |
| 比赛元信息 | `GET {base}/api/game/{game}` | 60s | 匿名 |
| 排行榜（前 N 队） | `GET {base}/api/game/{game}/team?page=1&page_size=50&order=score&asc=false&min_state=3` | 10–20s | 匿名 |
| 单位名映射 | `GET {base}/api/account/institute`（60s 一次足够，缓存） | 300s | 匿名 |
| 单队解题明细（可选） | `GET {base}/api/game/{game}/team/{team}/solve` | 按需 | 匿名 |
| 全局统计（可选） | `GET {base}/api/game/{game}/statistics` | 60s | **比赛管理员** |
| 题目清单（可选，用于"题目热度"分母） | `GET {base}/api/game/{game}/challenge?page=1&page_size=100` | 120s | **登录 + Verified + 参赛** |

- 注意 `page_size` 上限 **100**，超过会被 clamp。
- 排行榜响应是 **`[teams, total]` 二元组**，不是 `{data,total}`。
- `min_state`：`3` = 只算正常队伍；`2` = 含隐藏队伍（仅管理员有效，非管理员会被强制提升为 2）。
- 轮询必须错峰（例如排行榜 15s、统计 60s），避免撞上 IP 级限流。

**③ 把两者合并**

- 排行榜/统计作为"快照"，WS 事件作为"增量与高光"（一血、作弊判定、集群告警、题目上下线）。
- 快照里的 `history`（§2.1）可做分数曲线；**但不要用 `history.length` 当解题数**，
  里程碑/人工加分也会写入。
- 队伍 → 单位名：用 `institute_id` 查 ②的单位映射表（**不要指望记分牌里有 `institute_name`**）。

### 5.3 阻塞项 / 必须注意的坑（清单）

1. **游戏 token 只能用于 WS，不能用于任何 HTTP 接口。** 想读 `statistics` 必须另配一个
   该比赛的管理员账号（`Permission::Game` + 在 `game.admins` 里）；想读 `challenge`
   必须另配一个有 `Basic`+`Verified` 且已参赛的账号。
2. **WS 事件顶层键是 snake_case**（`submission` / `challenge` / `game` / `chat` / `devops`）。
   现有 `situation-board/server/events.mjs:99-189` 按大写键 `switch`，会全部识别失败，
   **必须修正**。
3. **WS 消息里没有 `game_id`**，服务端已按连接过滤；不要试图从载荷里取 `game_id`。
4. **没有 Cookie 会话机制**；`Cookie: session=...` 一定失败
   （`.env.example:22` 的示例需改）。可用 `Authorization: Bearer ...` 或 `Basic ...`。
5. **JWT 续期靠 `Set-Token` 响应头**，且该头**没有暴露给浏览器 JS**
   （`expose_headers` 未配置）。续期必须在 BFF 完成，并持久化新 token。
6. **错误响应是 `text/plain`**，不是 JSON；解析前先看 `content-type`。
7. **`{game}` 必须是数字 ID**，不支持比赛名；非法 → 412。
8. **比赛 token 只能从管理员视角的 `GET /api/game/{game}` 拿到**（`token` 字段），
   或用管理员账号 `POST /api/game/{game}/token` 重新生成（后者会使旧 token 立即失效，
   订阅中的 WS 不会主动断开，但重连会 403——看板需能感知并告警）。
   注意 `GET /api/game`（列表）里的 `token` 永远是 `null`（`game::get_page` 已脱敏）。
9. **`challenge` 列表的 `total` 是管理员口径**，可能大于实际返回条数；
   且省略 `page`/`page_size` 时分页位恒为 `1`。
10. **`institute_name` 不在记分牌响应里**（只有 `team::ExModel` 有）；
    现有 `ret2shell.mjs:162` 这一处需改为本地映射。
11. **响应不会被加密**——`x-ret2stream` 那套只作用于请求体，且是客户端本地开关。
    这**不是**阻塞项，可以放心用普通 `fetch`。
12. **限流**：默认 32 突发 / 500ms 恢复（约 2 req/s）**按客户端 IP** 计算，
    且优先信任 `x-forwarded-for`。BFF 若在反向代理后面，注意代理是否正确设置该头，
    否则所有看板请求可能落在同一个 IP 桶里。
13. **`devops` 事件不是稳定的集群监控来源**（受 `game_id` 过滤影响），
    集群指标请继续走 Prometheus/Grafana 那条线。
14. **隐私**：WS `submission` 事件里的 `submission.content` 是**原始 flag**，
    `operator.email` 是明文邮箱；BFF 归一化时要主动丢弃这两项再下发给浏览器
    （`events.mjs` 目前不读 `content`，做法正确；`describeUser` 只取 `nickname`，也正确）。

---

## 附录 A：URL 速查

设 `external_domain = ctf.example.com`、`external_https = true`、`api_base_path = /api`：

| 用途 | URL |
| --- | --- |
| 事件流 | `wss://ctf.example.com/api/event/connect?game_id=1&token=<game_token>&client=board/1.0` |
| 比赛详情 | `https://ctf.example.com/api/game/1` |
| 记分牌 | `https://ctf.example.com/api/game/1/team?page=1&page_size=100&order=score&asc=false&min_state=3` |
| 统计 | `https://ctf.example.com/api/game/1/statistics?training=false` |
| 题目列表 | `https://ctf.example.com/api/game/1/challenge?page=1&page_size=100` |
| 单位表 | `https://ctf.example.com/api/account/institute` |
| 队伍解题 | `https://ctf.example.com/api/game/1/team/3/solve` |
| 健康检查 | `https://ctf.example.com/api/ping`（返回 `pong` 纯文本，`routes/mod.rs:99,182-192`） |

```bash
# 匿名读记分牌（无需任何凭证）
curl -sS 'https://ctf.example.com/api/game/1/team?page=1&page_size=5&order=score&asc=false'

# 用管理员账号读统计（Basic 是最省事的服务账号方案）
curl -sS -u 'board-admin:password' 'https://ctf.example.com/api/game/1/statistics'
```

## 附录 B：一行代码级别的索引

| 主题 | 位置 |
| --- | --- |
| WS 端点与 token 校验 | `crates/server/src/routes/event/mod.rs:18,21-26,38-64` |
| WS 只发送 `Event`（不含 game_id） | `crates/event/src/lib.rs:57-74`（尤其 `:63`） |
| 10s 心跳 | `crates/event/src/lib.rs:75-81,96-101`；启动点 `crates/server/src/worker/event.rs:11-15` |
| `Event` 枚举 snake_case | `crates/event/src/events.rs:91-99` |
| 各事件结构体 | `crates/event/src/events.rs:4-89` |
| `api_base_path` 与 nest | `crates/server/src/routes/mod.rs:59,63,89`；`crates/config/src/server.rs:42` |
| 全局 CORS / codec | `crates/server/src/routes/mod.rs:64-78`；`crates/server/src/middleware/codec.rs:56-87` |
| 鉴权头解析 | `crates/server/src/middleware/auth.rs:186-225` |
| 权限守卫 | `crates/server/src/middleware/auth.rs:358-380,432-479,481-511` |
| 记分牌（匿名） | `crates/server/src/routes/game/team/mod.rs:44,48,256-299` |
| 统计（管理员） | `crates/server/src/routes/game/mod.rs:108-115`；`.../statistics.rs:16-33,130-136` |
| 题目列表（登录+参赛） | `crates/server/src/routes/game/challenge/mod.rs:33-124`；`.../resource.rs:35-94` |
| 比赛详情（脱敏） | `crates/server/src/routes/game/core.rs:246-258`；`crates/database/src/entities/game.rs:242-252` |
| 队伍模型 | `crates/database/src/entities/team.rs:63-95` |
| 用户模型 | `crates/database/src/entities/user.rs:40-77` |
| 题目模型 | `crates/database/src/entities/challenge.rs:84-144,279-290` |
| 提交模型 | `crates/database/src/entities/submission.rs:11-61,196-213,261-278` |
| 里程碑模型 | `crates/database/src/entities/challenge_milestone.rs:15-57` |
