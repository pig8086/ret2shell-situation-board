/**
 * 极简 Prometheus HTTP API 客户端。
 *
 * 既支持直连 Prometheus，也支持经 Grafana 的 `/api/datasources/proxy/uid/:uid`
 * 代理访问——后者只需要一个 Grafana 只读令牌，不必把 Prometheus 暴露到看板网络。
 *
 * 设计原则：任何一个查询失败都不应该拖垮整屏。失败时返回空结果并记录一次告警，
 * 由上层把对应面板渲染成「离线 / 无数据」，而不是抛异常中断整轮采集。
 */

export class PrometheusClient {
  constructor({ url, token, orgId, viaGrafana, timeoutMs = 12000 }) {
    this.url = url;
    this.token = token;
    this.orgId = orgId;
    this.viaGrafana = viaGrafana;
    this.timeoutMs = timeoutMs;
  }

  buildHeaders() {
    const headers = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    // Grafana 的数据源代理需要显式指定组织，否则多组织实例会 400。
    if (this.viaGrafana) headers["x-grafana-org-id"] = String(this.orgId ?? 1);
    return headers;
  }

  async request(pathname, params) {
    const url = new URL(`${this.url}${pathname}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }

    const response = await fetch(url, {
      headers: this.buildHeaders(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Prometheus ${pathname} 返回 ${response.status}${body ? `：${body.slice(0, 300)}` : ""}`);
    }

    const payload = await response.json();
    if (payload.status !== "success") {
      throw new Error(`Prometheus ${pathname} 查询失败：${payload.error ?? "未知错误"}`);
    }
    return payload.data;
  }

  /** 即时查询，返回原始 result（vector / matrix / scalar）。 */
  async query(expr) {
    const data = await this.request("/api/v1/query", { query: expr });
    return data?.result ?? null;
  }

  /** 区间查询，返回 matrix 结果数组。 */
  async queryRange(expr, { start, end, step }) {
    const data = await this.request("/api/v1/query_range", {
      query: expr,
      start: Math.floor(start),
      end: Math.floor(end),
      step,
    });
    return data?.result ?? [];
  }

  /**
   * 即时查询并归一化为 [{ metric, value }]。
   * Prometheus 的标量/向量都包在 result 里，这里统一成带数值的数组。
   */
  async queryVector(expr) {
    const result = await this.query(expr);
    if (!result) return [];

    if (Array.isArray(result)) {
      return result
        .map((item) => ({ metric: item.metric ?? {}, value: toNumber(item.value?.[1]) }))
        .filter((item) => Number.isFinite(item.value));
    }

    // scalar 结果形如 [timestamp, "value"]
    const scalar = toNumber(result.value?.[1] ?? result[1]);
    return Number.isFinite(scalar) ? [{ metric: {}, value: scalar }] : [];
  }

  /** 只关心单个数值的场景（集群总量类查询）。 */
  async queryScalar(expr) {
    const vector = await this.queryVector(expr);
    if (vector.length === 0) return null;
    return vector.reduce((sum, item) => sum + item.value, 0);
  }
}

/** Prometheus 的所有样本值都是字符串，统一转成数字，NaN/Inf 归为 null。 */
export function toNumber(raw) {
  if (raw === undefined || raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createPrometheusClient(options) {
  return new PrometheusClient(options);
}
