// Minimal Docker/Dokploy healthcheck: only checks GET /healthz on loopback.
const port = process.env.COLLECTOR_PORT ?? "3000";
fetch(`http://127.0.0.1:${port}/healthz`)
  .then((response) => process.exit(response.status === 200 ? 0 : 1))
  .catch(() => process.exit(1));
