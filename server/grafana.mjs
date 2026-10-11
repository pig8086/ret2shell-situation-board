/**
 * Grafana 只读客户端。
 *
 * 只做两件事：
 *   1. 探测实例健康度与数据源清单（供 scripts/probe.mjs 与排障接口使用）；
 *   2. 提供带鉴权的请求封装，供需要直连 Grafana REST API 的场景复用。
 *
 * 指标查询本身不走这里——那走 prometheus.mjs，因为它同时支持
 * 「直连 Prometheus」与「经 Grafana 数据源代理」两条路径。
 */

export class GrafanaClient {
  constructor({ url, token, orgId = 1, timeoutMs = 12000 }) {
    this.url = (url ?? "").replace(/\/+$/, "");
    this.token = token;
    this.orgId = orgId;
    this.timeoutMs = timeoutMs;
  }

  async request(pathname, { method = "GET" } = {}) {
    if (!this.url) throw new Error("未配置 GRAFANA_URL");

    const headers = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    headers["x-grafana-org-id"] = String(this.orgId);

    const response = await fetch(`${this.url}${pathname}`, {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const error = new Error(`Grafana ${pathname} 返回 ${response.status}${body ? `：${body.slice(0, 200)}` : ""}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  }

  /** 无需鉴权即可访问，用来把「地址不通」和「令牌不对」区分开。 */
  async health() {
    const response = await fetch(`${this.url}/api/health`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Grafana /api/health 返回 ${response.status}`);
    return await response.json();
  }

  /** 数据源清单，用来找出 Prometheus 的 uid。 */
  async listDatasources() {
    const raw = await this.request("/api/datasources");
    return (Array.isArray(raw) ? raw : []).map((item) => ({
      uid: item?.uid,
      name: item?.name,
      type: item?.type,
      isDefault: Boolean(item?.isDefault),
      url: item?.url ?? null,
    }));
  }

  /** 当前令牌对应的身份，用来判断只读令牌是否被接受、以及是什么角色。 */
  async currentUser() {
    const raw = await this.request("/api/user");
    return {
      login: raw?.login ?? null,
      name: raw?.name ?? null,
      isGrafanaAdmin: Boolean(raw?.isGrafanaAdmin),
      orgId: raw?.orgId ?? null,
    };
  }
}
