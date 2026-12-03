/**
 * 模型网关转发器（HTTP 反向代理版）。
 *
 * 作用：给用户容器一张「只能连到这里」的内网，
 *       它再把请求转发给模型服务（本地兼容网关或云端 Anthropic 兼容 API）。
 *
 *   本地：用户容器 ──> agent-gateway:3425 ──> http://host.docker.internal:3425
 *   云端：用户容器 ──> agent-gateway:3425 ──> https://api.deepseek.com/anthropic
 *
 * 安全要点：
 *   1. 用户容器只拿到一个假 token（PROXY_AUTH_TOKEN 不为空时由网关替换成真 key），
 *      即便用户在容器里 printenv，也拿不到你的真实密钥；
 *   2. 用户容器只能走这张内网，出不了外网、也摸不到宿主其它端口；
 *   3. 上游路径前缀（如 /anthropic）配在 PROXY_TARGET_URL 里，容器不用知道。
 */
import http from "node:http";
import https from "node:https";

const LISTEN_PORT = Number(process.env.PROXY_PORT || 3425);
const TARGET_URL = new URL(process.env.PROXY_TARGET_URL || "http://host.docker.internal:3425");
const TARGET_PATH = TARGET_URL.pathname.replace(/\/$/, "");
const IS_HTTPS = TARGET_URL.protocol === "https:";
const TARGET_HOST = TARGET_URL.hostname;
const TARGET_PORT = Number(TARGET_URL.port || (IS_HTTPS ? 443 : 80));
const AUTH_TOKEN = process.env.PROXY_AUTH_TOKEN || "";
const UPSTREAM_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 600_000);

const server = http.createServer((req, res) => {
  const headers = { ...req.headers, host: TARGET_URL.host };
  if (AUTH_TOKEN) {
    headers.authorization = `Bearer ${AUTH_TOKEN}`;
    headers["x-api-key"] = AUTH_TOKEN;
  }

  const upstream = (IS_HTTPS ? https : http).request(
    {
      host: TARGET_HOST,
      port: TARGET_PORT,
      method: req.method,
      path: TARGET_PATH + (req.url || "/"),
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );

  upstream.on("timeout", () => {
    upstream.destroy(new Error(`上游超过 ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} 秒没响应`));
  });

  upstream.on("error", (err) => {
    console.error(`[agent-gateway] 上游错误: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ error: `网关连不上模型服务: ${err.message}` }));
  });

  req.pipe(upstream);
});

server.listen(LISTEN_PORT, "0.0.0.0", () => {
  console.log(
    `[agent-gateway] 监听 ${LISTEN_PORT}，转发到 ${TARGET_URL.origin}${TARGET_PATH}` +
      (AUTH_TOKEN ? "（已代填上游密钥）" : ""),
  );
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
