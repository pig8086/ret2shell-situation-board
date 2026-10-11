/**
 * 从记分牌历史还原解题事件。
 *
 * 为什么需要它：平台的 WebSocket 只推**实时的**事件，没有任何历史回放。
 * 比赛进行到中后段、或者看板是在比赛开始很久之后才上线的，
 * 只靠事件推送会让「解题动态」「一血」「每分钟解题」全是空的——
 * 而这些恰恰是领导最想看的三个指标。
 *
 * 好在记分牌的 `history` 里存着每支队伍的完整累计得分轨迹：
 * 每个点都有时间戳、题目 id 与血数，等价于一条完整的解题记录。
 * 把它还原成事件，看板一启动就有真实的近期活动，而不是空转等运气。
 *
 * 还原出的事件带 `source: "scoreboard"`，与真实推送（`source: "live"`）
 * 区分开，前端据此决定是否标注为「历史」。
 */

const DEFAULT_LIMIT = 400;

export function deriveSolveEvents(teams, challenges, { since, limit = DEFAULT_LIMIT } = {}) {
  const index = new Map();
  for (const challenge of challenges ?? []) {
    if (challenge?.id !== undefined) index.set(challenge.id, challenge);
  }

  const events = [];

  for (const team of teams ?? []) {
    if (team?.id === null || team?.id === undefined) continue;

    for (const point of team.history ?? []) {
      if (point.at < since) continue;

      const challengeId = point.challengeId ?? null;
      const challenge = challengeId !== null ? index.get(challengeId) : null;
      const name = challenge?.name ?? (challengeId !== null ? `题目 #${challengeId}` : "未知题目");

      events.push({
        // 稳定的 id：同一次解题在后续每一次刷新里都会得到同一个 id，从而被账本去重，
        // 既不会重复计数，也不会在大屏上反复重放同一个冲击波。
        id: `h:${team.id}:${point.at}:${challengeId ?? 0}`,
        ts: point.at,
        // 同样不做一血判定：记分牌历史也只有有限窗口。
        kind: "solve",
        severity: "success",
        source: "scoreboard",
        team: { id: team.id, name: team.name },
        user: null,
        challenge: {
          id: challengeId,
          name,
          category: challenge?.category ?? "未分类",
        },
        blood: null,
        message: `${team.name} 解题成功 ${name}`,
      });
    }
  }

  events.sort((a, b) => b.ts - a.ts);
  return events.slice(0, limit);
}

/**
 * 从提交记录还原事件 —— 这是后台「提交日志」的同一份数据。
 *
 * 比记分牌历史更完整：记分牌只记录"得分"那一刻，而这里连**错误提交**都有。
 *
 * 关于「一血」：**不做**判定。看板只能读到有限时间窗内的提交，
 * 窗口外的更早提交无从得知，因此"这道题最早的三次正确提交"算出来必然不准。
 * 一个不准的竞技指标比没有这个指标更糟，所以正确提交一律记为普通解题。
 *
 * 事件 id 用 `s:<提交 id>`，与实时推送共用同一 id 空间，因此天然不会重复。
 */
export function deriveSubmissionEvents(submissions, challenges, { since = 0, limit = DEFAULT_LIMIT } = {}) {
  const index = new Map();
  for (const challenge of challenges ?? []) {
    if (challenge?.id !== undefined) index.set(challenge.id, challenge);
  }

  const ordered = (submissions ?? [])
    .filter((item) => item?.at !== null && item?.at !== undefined && item.at >= since)
    .sort((a, b) => a.at - b.at);

  const events = [];

  for (const item of ordered) {
    const challenge = item.challengeId !== null ? index.get(item.challengeId) : null;
    const name =
      challenge?.name ??
      item.challengeName ??
      (item.challengeId !== null ? `题目 #${item.challengeId}` : "未知题目");
    const category = challenge?.category ?? "未分类";

    const team = item.teamName ? { id: item.teamId, name: item.teamName } : null;
    const user = item.userName ? { id: item.userId, name: item.userName } : null;

    let severity;
    let label;

    if (item.solved === true) {
      severity = "success";
      label = "解题成功";
    } else if (item.solved === false) {
      severity = "warning";
      label = "提交错误";
    } else {
      severity = "info";
      label = "等待判定";
    }

    events.push({
      id: `s:${item.id}`,
      ts: item.at,
      kind: item.solved === true ? "solve" : "submission",
      severity,
      blood: null,
      source: "submission",
      team,
      user,
      challenge: { id: item.challengeId, name, category },
      message: `${team?.name ?? user?.name ?? "未知队伍"} ${label} ${name}`,
    });
  }

  events.sort((a, b) => b.ts - a.ts);
  return events.slice(0, limit);
}

/**
 * 已攻克的题目数。
 *
 * 优先用平台统计的 `challenge_solves`（覆盖全部 647 支队伍），
 * 拿不到时退化为看板自己观察到的事件（只覆盖抓取到的那几十支队伍）。
 */
export function countSolvedChallenges(statistics, challenges, heat) {
  const fromStats = statistics?.challenge_solves;
  if (fromStats && typeof fromStats === "object") {
    const solved = Object.values(fromStats).filter((count) => Number(count) > 0).length;
    if (solved > 0) return solved;
  }

  const solved = new Set();
  for (const challenge of challenges ?? []) {
    if ((heat?.[challenge.id] ?? 0) > 0) solved.add(challenge.id);
  }
  return solved.size;
}
