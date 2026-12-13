# Lunar Frontier — Cloud Deployment (Spec 47 §3.3, TASK-PLAY-094d)

Tier 1 launch topology: one stateful authoritative shard pod (Fastify + `ws`,
20 Hz tick, SQLite WAL) with a Litestream backup sidecar, a two-replica static
Nginx web tier serving the Vite bundle, and a TLS WebSocket Ingress that makes
everything same-origin so the client needs no baked-in server URL.

```
Internet ──wss──▶ Ingress (TLS, 3600 s WS timeouts, CORS)
                   ├─ /ws /api /ready /metrics ──▶ lunar-shard:3030 ──▶ PVC (RWO)
                   │                                   └─ litestream sidecar ──▶ S3
                   └─ / ────────────────────────▶ lunar-web:8080 (nginx, dist/)
```

## Build the shard image

From `games/lunar-frontier/`:

```bash
# Same-origin bundle (recommended):
docker build -f deploy/Dockerfile -t lunar-frontier-shard:latest .

# Or bake an explicit endpoint into the static bundle (CDN-on-CDN setups):
docker build -f deploy/Dockerfile --build-arg VITE_WS_URL=wss://lunar.example.com \
  -t lunar-frontier-shard:latest .
```

Multi-stage Node 22 Alpine: `client-build` (Vite `dist/`) → `server-deps`
(prod `node_modules` incl. `tsx` + sqlite3 native) → `runtime` (non-root
`lunar` UID 1001, read-only rootfs in K8s, `/ready` HEALTHCHECK).

## WebSocket URL resolution (client)

`NetworkClient.detectServerUrl()` precedence
(pure core exported as `resolveServerUrl` for tests):

1. explicit `new NetworkClient({ url })`
2. `VITE_WS_URL` — Vite bundle-time env (build arg above) or process env
3. `globalThis.LUNAR_WS_URL` — injected at container runtime (`config.js`)
4. `WS_URL` process env (legacy)
5. same-origin: `wss://<page host>/ws` (`ws://` on http)
6. `ws://127.0.0.1:3000/ws` dev fallback

With the Ingress below, leave `VITE_WS_URL` empty: the page and the shard
share one origin and `/ws` is routed to the shard pod.

## Web image

The shard image bakes `dist/` at `/app/dist`. For the standalone web tier,
publish it once (run after each release):

```bash
docker run --rm lunar-frontier-shard:latest true  # warm cache, sanity
docker create --name lf-web lunar-frontier-shard:latest
docker export lf-web - | docker import - lunar-frontier-web:latest  # or:
# FROM nginx:1.27-alpine + COPY --from=client-build /app/dist /usr/share/nginx/html
docker rm lf-web
```

Prefer a tiny dedicated Dockerfile (`nginx` + `COPY dist/`) in CI; the
deployment's `site` volume mounts the resulting tree.

## Deploy

```bash
kubectl apply -k deploy/k8s/

# Secrets (once; never commit real values — see secret.example.yaml):
kubectl -n lunar-frontier create secret generic lunar-shard-secrets \
  --from-literal=LUNAR_SESSION_SECRET="$(openssl rand -hex 32)" \
  --from-literal=LITESTREAM_REPLICA_BUCKET=my-lunar-backups \
  --from-literal=LITESTREAM_ENDPOINT= \
  --from-literal=AWS_ACCESS_KEY_ID=... \
  --from-literal=AWS_SECRET_ACCESS_KEY=...
```

Adjust `ingress.yaml` host/CORS origin and `pvc.yaml` storageClass per cluster.

## Backup & restore (Litestream)

- Continuous WAL streaming + 5 min snapshots to `s3://<bucket>/lunar-frontier/`.
- Restore onto a fresh PVC:
  ```bash
  kubectl -n lunar-frontier exec deploy/lunar-shard -c litestream -- \
    litestream restore -config /etc/litestream.yml -o /data/lunarfrontier.db \
    s3 lunar-frontier/lunarfrontier.db
  ```
- `Deployment` uses `Recreate`: the RWO volume detaches from the old pod
  before the new one attaches — no split-brain WAL divergence.

## Observability

- `GET /ready` — readiness (DB + tick-loop health), `/health` — liveness.
- `GET /metrics` — Prometheus: connected players, tick p50/p95/p99 ms,
  WS bytes/sec, DB query latency, AOI bookkeeping (Phase 3).
- Pod template carries `prometheus.io/scrape` annotations.
- Server emits structured logs via Fastify/pino.

## Verification

```bash
npm run smoke:spec47:phase4   # artifact contract + URL precedence, headless
python3 -c "import yaml,glob,sys; [list(yaml.safe_load_all(open(f))) for f in glob.glob('deploy/k8s/*.yaml')]; print('yaml ok')"
npx -y kubectl@1.28 kustomize deploy/k8s >/dev/null  # optional schema lint
```
