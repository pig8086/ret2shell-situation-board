import type { ScoreboardTeam } from "./types";

/**
 * 队伍在指定时间窗内新增的分数。
 *
 * history 里存的是每次得分后的累计分（按时间升序），所以窗口增量
 * 就是「当前分 − 窗口开始前最后一个累计分」。
 */
export function recentGain(team: ScoreboardTeam, windowMs: number, now: number): number {
  const since = now - windowMs;
  let base = 0;
  for (const point of team.history) {
    if (point.at > since) break;
    base = point.score;
  }
  return Math.max(0, team.score - base);
}

/**
 * 名次变化：正数表示上升几位，负数表示下降。
 *
 * 名次是「相对量」，只有比较前后两次快照才有意义，因此调用方需要自己保存
 * 上一轮的名次表。
 */
export function rankMovement(previous: Map<number, number>, teams: ScoreboardTeam[]) {
  const movement = new Map<number, number>();
  for (const team of teams) {
    if (team.id === null) continue;
    const before = previous.get(team.id);
    if (before !== undefined && before !== team.rank) {
      movement.set(team.id, before - team.rank);
    }
  }
  return movement;
}
