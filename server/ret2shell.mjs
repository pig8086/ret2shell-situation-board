import { createHash } from "node:crypto";

/**
 * ret2shell 只读 HTTP 客户端。
 *
 * 接口用到四个：
 *   GET  /game/{id}             比赛详情（名称、起止时间、冻结状态）
 *   GET  /game/{id}/team        记分牌：返回 [Team[], total]，按分数倒序
 *   GET  /game/{id}/statistics  全局统计（**需要比赛管理员**）
 *   GET  /game/{id}/challenge   题目清单（**需要登录 + 已验证 + 参赛资格**）
 *
 * 认证方式与 spark-website 一致（平台没有 Cookie 会话）：
 *   1. GET  /account/captcha/cli 取得工作量证明挑战；
 *   2. 解出 nonce，使 sha256("<seed>-<nonce>") 的十六进制以 difficulty 个 0 开头；
 *   3. POST /account/login { account, password, captcha_id, captcha_answer }；
 *   4. 令牌从 **`Set-Token` 响应头**下发，之后作为 `Authorization: Bearer` 发送，
 *      并且平台可能在任意一次已认证响应里轮换它，所以每次都要读这个头。
 *
 * 之所以值得登录：只靠事件推送拿不到历史。
 * 记分牌里的 `history` 是每支队伍的完整得分轨迹，登录后才能读到的统计与题目清单
 * 则让「得分趋势」「题目分类」在比赛刚开始、事件还很少时就有完整内容。
 */

/** 平台上 chrono 的 `DateTime<Utc>` 有两种线上表示：ts_seconds 整数 或 RFC3339 字符串。 */
export function toMillis(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    // 10 位当秒，13 位当毫秒——平台的 ts_seconds 是前者。
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** 队伍状态：0 封禁 / 1 待审核 / 2 隐藏 / 3 正常。 */
const TEAM_STATE = { 0: "banned", 1: "pending", 2: "hidden", 3: "passed" };

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

/**
 * 求解平台下发的工作量证明。
 *
 * 挑战形如 "3#<seed>"：difficulty 是要求的十六进制前导零个数，seed 是前缀。
 * 难度通常只有 3–5，几万到上百万次哈希即可命中。
 */
export function solvePow(challenge) {
  const [difficultyRaw, seed] = String(challenge ?? "").split("#");
  const difficulty = Number.parseInt(difficultyRaw, 10);
  if (!Number.isFinite(difficulty) || difficulty < 0 || !seed) {
    throw new Error(`无法解析工作量证明挑战：${challenge}`);
  }

  const prefix = "0".repeat(difficulty);
  const limit = 1 << 26;
  for (let nonce = 0; nonce < limit; nonce += 1) {
    const candidate = `${seed}-${nonce}`;
    if (sha256Hex(candidate).startsWith(prefix)) return candidate;
  }
  throw new Error(`工作量证明难度过高（difficulty ${difficulty}）`);
}

/** 解析 JWT 的 exp，用于判断令牌是否还值得留着。 */
function decodeExpiry(token) {
  try {
    const [, payload] = String(token).split(".");
    if (!payload) return null;
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof decoded?.exp === "number" ? decoded.exp : null;
  } catch {
    return null;
  }
}

export class Ret2ShellClient {
  constructor({ baseUrl, apiBase, gameId, authHeader, account, password, timeoutMs = 10000 }) {
    this.baseUrl = baseUrl;
    this.apiBase = apiBase;
    this.gameId = gameId;
    this.timeoutMs = timeoutMs;

    /** 静态认证头（如手工粘贴的 JWT / Basic），设置后优先于账号密码登录。 */
    this.pinnedHeader = authHeader;
    this.account = account;
    this.password = password;

    this.token = null;
    this.tokenExpiresAt = null;
    /** 并发调用时只登录一次。 */
    this.loginPromise = null;
    /** 供排障接口读取，不包含任何凭据。 */
    this.authState = "anonymous";
  }

  get canAuthenticate() {
    return Boolean(this.pinnedHeader) || Boolean(this.account && this.password);
  }

  parsePinnedHeader() {
    const separator = this.pinnedHeader.indexOf(":");
    if (separator <= 0) return null;
    return {
      name: this.pinnedHeader.slice(0, separator).trim(),
      value: this.pinnedHeader.slice(separator + 1).trim(),
    };
  }

  buildHeaders({ anonymous = false, json = false } = {}) {
    const headers = { accept: "application/json" };
    if (json) headers["content-type"] = "application/json";
    if (anonymous) return headers;

    if (this.pinnedHeader) {
      const parsed = this.parsePinnedHeader();
      if (parsed) headers[parsed.name.toLowerCase()] = parsed.value;
      return headers;
    }
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  isTokenFresh() {
    if (!this.token) return false;
    // 没有 exp 时只能先当作有效，靠 401 兜底。
    if (this.tokenExpiresAt === null) return true;
    // 留 10 分钟余量，避免刚好在请求途中过期。
    return this.tokenExpiresAt - Date.now() / 1000 > 600;
  }

  /** 确保手上有可用令牌；未配置账号时静默返回 null（匿名访问仍然可用）。 */
  async ensureToken() {
    if (this.pinnedHeader) {
      this.authState = "pinned";
      return null;
    }
    if (!this.account || !this.password) {
      this.authState = "anonymous";
      return null;
    }
    if (this.isTokenFresh()) return this.token;

    if (!this.loginPromise) {
      this.loginPromise = this.login().finally(() => {
        this.loginPromise = null;
      });
    }
    return await this.loginPromise;
  }

  async login() {
    const captcha = await this.rawJson("/account/captcha/cli", undefined, { anonymous: true });
    // 挑战可能是 "difficulty#seed"，也可能把两者拆在不同字段里，两种都接受。
    const challenge =
      captcha?.challenge ??
      (captcha?.criteria?.difficulty !== undefined && captcha?.criteria?.challenge
        ? `${captcha.criteria.difficulty}#${captcha.criteria.challenge}`
        : null);
    if (!challenge) throw new Error("平台未返回可解析的验证码挑战");

    const answer = solvePow(challenge);
    const response = await this.rawRequest("/account/login", undefined, {
      method: "POST",
      anonymous: true,
      body: {
        account: this.account,
        password: this.password,
        captcha_id: captcha.id,
        captcha_answer: answer,
      },
    });

    const token = response.headers.get("set-token");
    if (!response.ok || !token) {
      const error = new Error(`ret2shell 登录失败（HTTP ${response.status}）`);
      error.status = response.status;
      this.authState = "failed";
      throw error;
    }

    this.token = token;
    this.tokenExpiresAt = decodeExpiry(token);
    this.authState = "authenticated";
    return token;
  }

  async rawRequest(pathname, params, { method = "GET", anonymous = false, body } = {}) {
    const url = new URL(`${this.baseUrl}${this.apiBase}${pathname}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }

    const response = await fetch(url, {
      method,
      headers: this.buildHeaders({ anonymous, json: body !== undefined }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    // 平台可能在任何一次已认证响应里轮换令牌。
    // 匿名请求（例如登录本身）不采纳，否则会把一次匿名响应误当成会话。
    const rotated = response.headers.get("set-token");
    if (rotated && !anonymous && (this.token || this.pinnedHeader)) {
      this.token = rotated;
      this.tokenExpiresAt = decodeExpiry(rotated);
    }

    return response;
  }

  async rawJson(pathname, params, options) {
    const response = await this.rawRequest(pathname, params, options);
    if (!response.ok) {
      const error = new Error(`ret2shell ${pathname} 返回 ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  }

  async get(pathname, params, { retry = true } = {}) {
    await this.ensureToken();
    const response = await this.rawRequest(pathname, params);

    // 令牌失效：丢掉重登一次，只重试一次，避免账号被登录次数限流冻结。
    if (response.status === 401 && retry && this.canAuthenticate && !this.pinnedHeader) {
      this.token = null;
      this.tokenExpiresAt = null;
      return await this.get(pathname, params, { retry: false });
    }

    if (!response.ok) {
      const error = new Error(`ret2shell ${pathname} 返回 ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  }

  async getGame() {
    return normalizeGame(await this.get(`/game/${this.gameId}`));
  }

  /** 比赛列表（匿名可读），用于在只配了站点地址时发现 game_id。响应是 [games, total]。 */
  async getGameList({ page = 1, pageSize = 50 } = {}) {
    const raw = await this.get("/game", { page, page_size: pageSize });
    const [games] = Array.isArray(raw) ? raw : [raw?.data ?? [], raw?.total ?? 0];
    return (games ?? []).map((item) => ({
      id: item?.id,
      name: item?.name ?? "未命名比赛",
      hostType: item?.host_type,
      startAt: toMillis(item?.start_at),
      endAt: toMillis(item?.end_at),
    }));
  }

  /**
   * 记分牌。min_state=3 只取正常参赛队伍，按分数倒序。
   * 响应是 [teams, total] 的二元组；`history` 即每队的累计得分轨迹。
   */
  async getScoreboard({ page = 1, pageSize = 100 } = {}) {
    const raw = await this.get(`/game/${this.gameId}/team`, {
      min_state: 3,
      page,
      page_size: pageSize,
      asc: false,
      order: "score",
    });

    const [teams, total] = Array.isArray(raw) ? raw : [raw?.data ?? [], raw?.total ?? 0];
    return {
      total: typeof total === "number" ? total : (teams?.length ?? 0),
      teams: (teams ?? []).map((team, index) => normalizeTeam(team, index)),
    };
  }

  async getStatistics() {
    return await this.get(`/game/${this.gameId}/statistics`);
  }

  /**
   * 提交记录 —— 比赛后台「提交日志」用的就是这一个接口。需要比赛管理员。
   *
   * 返回 [ExModel[], total]，按提交时间**倒序**，每条带 user_name / team_name /
   * challenge_name / solved。这是比记分牌历史更完整的来源：记分牌只记录"得分"，
   * 而这里连**错误提交**都有，因此解题动态才能和后台日志对得上。
   */
  async getSubmissions({ page = 1, pageSize = 100 } = {}) {
    const raw = await this.get(`/game/${this.gameId}/submission`, { page, page_size: pageSize });
    const [list, total] = Array.isArray(raw) ? raw : [raw?.data ?? [], raw?.total ?? 0];
    return {
      total: typeof total === "number" ? total : (list?.length ?? 0),
      submissions: (list ?? []).map(normalizeSubmission),
    };
  }

  /**
   * 增量抓取新提交。
   *
   * `submission.id` 自增，因此可以拿"上次见过的最大 id"当水位线：
   * 一旦某一页出现旧记录就说明已经追上进度，可以停止翻页。
   * 首轮会一直翻到 maxPages 把近期历史拉齐，之后每次刷新通常只需 1 页。
   */
  async getSubmissionsAfter({ afterId = 0, maxPages = 10, pageSize = 100 } = {}) {
    const collected = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const { submissions } = await this.getSubmissions({ page, pageSize });
      if (submissions.length === 0) break;

      const fresh = submissions.filter((item) => item.id !== null && item.id > afterId);
      collected.push(...fresh);

      // 本页混有已见过的记录 → 已经追上上次的进度，不必再往回翻。
      if (fresh.length < submissions.length) break;
    }
    return collected;
  }

  /** 题目清单。返回 [Challenge[], total]。 */
  async getChallenges({ page = 1, pageSize = 200 } = {}) {
    const raw = await this.get(`/game/${this.gameId}/challenge`, { page, page_size: pageSize });
    const [challenges] = Array.isArray(raw) ? raw : [raw?.data ?? [], raw?.total ?? 0];
    return (challenges ?? []).map(normalizeChallenge);
  }

  /**
   * 单位清单（id → 名称）。匿名可读，只脱敏掉 token 字段。
   *
   * 必要的原因：记分牌返回的是 `team::Model`，它只有 `institute_id`，
   * 并没有 `institute_name`（那是 ExModel 才有的字段），所以名称必须另外映射。
   */
  async getInstitutes() {
    const raw = await this.get("/account/institute");
    const list = Array.isArray(raw) ? raw : (raw?.data ?? []);
    const map = new Map();
    for (const institute of list) {
      if (institute?.id !== undefined && institute?.name) map.set(institute.id, institute.name);
    }
    return map;
  }
}

export function normalizeGame(raw) {
  if (!raw) return null;
  return {
    id: raw.id,
    name: raw.name ?? "未命名比赛",
    brief: raw.brief ?? "",
    startAt: toMillis(raw.start_at),
    endAt: toMillis(raw.end_at),
    registerAt: toMillis(raw.register_at),
    archiveAt: toMillis(raw.archive_at),
    hidden: Boolean(raw.hidden),
    offline: Boolean(raw.offline),
    frozen: Boolean(raw.frozen),
    hostType: raw.host_type,
    teamSize: raw.team_size,
    logo: raw.logo ?? null,
    // token 是平台的推送凭证，绝不透传到浏览器。
  };
}

export function normalizeTeam(raw, index = 0) {
  const history = Array.isArray(raw?.history)
    ? raw.history
        .map((entry) => ({
          score: Number(entry?.score ?? 0),
          at: toMillis(entry?.changed_at),
          challengeId: entry?.challenge_id ?? null,
          blood: entry?.blood_state ?? null,
        }))
        .filter((entry) => entry.at !== null)
        .sort((a, b) => a.at - b.at)
    : [];

  return {
    id: raw?.id,
    name: raw?.name ?? "未知队伍",
    score: Number(raw?.score ?? 0),
    state: TEAM_STATE[raw?.state] ?? "unknown",
    // team::Model 只有 institute_id；名称由 Ret2ShellClient.getInstitutes() 映射后回填。
    instituteId: raw?.institute_id ?? null,
    institute: raw?.institute_name ?? null,
    tag: raw?.tag ?? null,
    lastActiveAt: toMillis(raw?.last_active_at),
    // 每次分数变化就是一次得分，因此历史长度即解题数。
    solves: history.length,
    history,
    fallbackRank: index + 1,
  };
}

/**
 * 提交记录的归一化。
 *
 * 隐私约束：`content` 是选手提交的原始 flag、`result` 可能带 checker 输出，
 * 两者一律**不取**——看板只关心"谁、什么时候、哪道题、对没对"。
 */
export function normalizeSubmission(raw) {
  return {
    id: raw?.id ?? null,
    at: toMillis(raw?.created_at),
    teamId: raw?.team_id ?? null,
    teamName: raw?.team_name ?? null,
    userId: raw?.user_id ?? null,
    userName: raw?.user_name ?? null,
    challengeId: raw?.challenge_id ?? null,
    challengeName: raw?.challenge_name ?? null,
    score: raw?.score ?? null,
    // true = 正确 / false = 错误 / null = 尚未判定
    solved: typeof raw?.solved === "boolean" ? raw.solved : null,
  };
}

/** 分类来自 `tag` 数组中 primary 的那个标签——平台没有独立的 category 字段。 */
export function normalizeChallenge(raw) {  const tags = Array.isArray(raw?.tag) ? raw.tag : [];
  const primary = tags.find((tag) => tag?.primary) ?? tags[0];
  return {
    id: raw?.id,
    name: raw?.name ?? "未知题目",
    category: primary?.name ?? "未分类",
    score: Number(raw?.score ?? 0),
    hidden: Boolean(raw?.hidden),
    releaseAt: toMillis(raw?.release_at),
  };
}

/**
 * 把队伍列表整理成记分牌：名次、分数、解题数、以及最近一次得分时间。
 */
export function buildScoreboard(teams) {
  return teams.map((team, index) => ({
    ...team,
    rank: index + 1,
    lastScoreAt: team.history.length > 0 ? team.history[team.history.length - 1].at : null,
  }));
}
