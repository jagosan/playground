/**
 * Spec 47 Phase 4 smoke — Cloud Container & Kubernetes Manifests.
 *
 * Pure Node headless verification (NullEngine-safe: no DOM/canvas/Babylon in
 * the dependency graph): exercises the TASK-PLAY-094d contract —
 *   1. `resolveServerUrl` pure precedence: explicit env URL > page origin
 *      (same-origin `/ws`, `wss://` on https) > loopback dev default.
 *   2. `NetworkClient.detectServerUrl()` env chain under Node:
 *      VITE_WS_URL > globalThis.LUNAR_WS_URL > WS_URL > loopback.
 *   3. `deploy/Dockerfile` production contract: multi-stage Node 22 Alpine
 *      (client-build/server-deps/runtime), VITE_WS_URL build arg, non-root
 *      USER, EXPOSE 3030, /ready HEALTHCHECK, tsx entrypoint.
 *   4. `deploy/k8s/` manifest contract: Recreate shard Deployment with
 *      /ready readiness + /health liveness probes, Litestream sidecar with
 *      RWO PVC, Services, TLS Ingress with 3600 s WebSocket timeouts and
 *      CORS restricted to the web origin, kustomization wiring.
 *   5. YAML well-formedness of every manifest via PyYAML, and secret
 *      template hygiene (placeholders only, no committed credentials).
 *
 * Run: npx tsx scripts/smoke-spec47-phase4.ts
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NetworkClient, resolveServerUrl } from '../src/network/NetworkClient';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEPLOY = path.join(PKG_ROOT, 'deploy');
const K8S = path.join(DEPLOY, 'k8s');

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function read(rel: string): string {
  return fs.readFileSync(path.join(PKG_ROOT, rel), 'utf8');
}

// ---------------------------------------------------------------------------
// 1. resolveServerUrl pure precedence
// ---------------------------------------------------------------------------
console.log('[1/5] resolveServerUrl precedence (pure, headless)');
check(
  'explicit env URL wins over host',
  resolveServerUrl({ envUrl: 'wss://shard.example/ws', host: 'game.example', protocol: 'https:' }) ===
    'wss://shard.example/ws',
);
check(
  'https page origin → same-origin wss /ws',
  resolveServerUrl({ host: 'lunar.jagosan.com', protocol: 'https:' }) ===
    'wss://lunar.jagosan.com/ws',
);
check(
  'http page origin → same-origin ws /ws',
  resolveServerUrl({ host: 'localhost:5174', protocol: 'http:' }) === 'ws://localhost:5174/ws',
);
check(
  'empty env URL falls through to host origin',
  resolveServerUrl({ envUrl: '', host: 'lunar.example', protocol: 'https:' }) ===
    'wss://lunar.example/ws',
);
check(
  'no env, no host → loopback dev default',
  resolveServerUrl({}) === 'ws://127.0.0.1:3000/ws',
);

// ---------------------------------------------------------------------------
// 2. NetworkClient.detectServerUrl env chain (Node: no `location`)
// ---------------------------------------------------------------------------
console.log('[2/5] NetworkClient.detectServerUrl env chain');
const savedVite = process.env['VITE_WS_URL'];
const savedWs = process.env['WS_URL'];
const injected = (globalThis as { LUNAR_WS_URL?: string });
const savedInjected = injected.LUNAR_WS_URL;
try {
  delete process.env['VITE_WS_URL'];
  delete process.env['WS_URL'];
  delete injected.LUNAR_WS_URL;

  process.env['VITE_WS_URL'] = 'wss://vite.example/ws';
  process.env['WS_URL'] = 'wss://legacy.example/ws';
  check('VITE_WS_URL beats WS_URL', NetworkClient.detectServerUrl() === 'wss://vite.example/ws');

  process.env['VITE_WS_URL'] = '';
  check('empty VITE_WS_URL falls through to WS_URL', NetworkClient.detectServerUrl() === 'wss://legacy.example/ws');

  delete process.env['WS_URL'];
  injected.LUNAR_WS_URL = 'wss://runtime-injected.example/ws';
  check('globalThis.LUNAR_WS_URL runtime injection honored', NetworkClient.detectServerUrl() === 'wss://runtime-injected.example/ws');

  process.env['VITE_WS_URL'] = 'wss://vite.example/ws';
  check('VITE_WS_URL beats runtime injection', NetworkClient.detectServerUrl() === 'wss://vite.example/ws');

  delete process.env['VITE_WS_URL'];
  delete injected.LUNAR_WS_URL;
  check('clean env under Node → loopback default', NetworkClient.detectServerUrl() === 'ws://127.0.0.1:3000/ws');

  const client = new NetworkClient({ url: 'wss://explicit.example/ws' });
  check('explicit constructor url stored verbatim', client.url === 'wss://explicit.example/ws');
} finally {
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore('VITE_WS_URL', savedVite);
  restore('WS_URL', savedWs);
  if (savedInjected === undefined) delete injected.LUNAR_WS_URL;
  else injected.LUNAR_WS_URL = savedInjected;
}

// ---------------------------------------------------------------------------
// 3. Dockerfile contract
// ---------------------------------------------------------------------------
console.log('[3/5] deploy/Dockerfile production contract');
check('deploy/Dockerfile exists', fs.existsSync(path.join(DEPLOY, 'Dockerfile')));
const dockerfile = read('deploy/Dockerfile');
const dockerNoComments = dockerfile
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n');
const fromStages = [...dockerNoComments.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1]);
check('multi-stage build (>= 3 named stages)', fromStages.length >= 3, fromStages.join(','));
check(
  'stages client-build/server-deps/runtime present',
  fromStages.includes('client-build') && fromStages.includes('server-deps') && fromStages.includes('runtime'),
);
check('Node 22 Alpine base image', /node:22-alpine/.test(dockerNoComments));
check('VITE_WS_URL build arg wired into client build', /ARG VITE_WS_URL/.test(dockerNoComments) && /ENV VITE_WS_URL/.test(dockerNoComments));
check('runs vite build for static bundle', /npm run build/.test(dockerNoComments));
check('production deps only in runtime stage', /npm ci --omit=dev/.test(dockerNoComments));
check('non-root user (addgroup/adduser + USER lunar)', /adduser[^\n]*lunar/.test(dockerNoComments) && /^USER lunar$/m.test(dockerNoComments));
check('EXPOSE 3030', /^EXPOSE 3030$/m.test(dockerNoComments));
check('HEALTHCHECK probes /ready', /HEALTHCHECK[\s\S]*?\/ready/.test(dockerNoComments));
check('ENTRYPOINT runs authoritative shard via tsx', /ENTRYPOINT\s*\[[^\]]*tsx[^\]]*src\/server\/index\.ts/.test(dockerNoComments));

// ---------------------------------------------------------------------------
// 4. deploy/k8s manifest contract
// ---------------------------------------------------------------------------
console.log('[4/5] deploy/k8s manifest contract');
const shardDep = read('deploy/k8s/deployment-shard.yaml');
check('shard: kind Deployment', /^kind: Deployment$/m.test(shardDep));
check('shard: Recreate strategy for RWO SQLite PVC', /type: Recreate/.test(shardDep));
check('shard: readinessProbe GET /ready', /readinessProbe:[\s\S]*?path: \/ready/.test(shardDep));
check('shard: livenessProbe GET /health', /livenessProbe:[\s\S]*?path: \/health/.test(shardDep));
check('shard: litestream backup sidecar', /name: litestream/.test(shardDep) && /image: litestream\/litestream:/.test(shardDep));
check('shard: sidecar runs continuous replicate', /args: \[["']replicate["']/.test(shardDep));
check('shard: mounts RWO PVC at /data', /persistentVolumeClaim:[\s\S]*?claimName: lunar-shard-data/.test(shardDep));
check('shard: runAsNonRoot', /runAsNonRoot: true/.test(shardDep));
check('shard: DB_PATH on PVC volume', /DB_PATH[\s\S]{0,80}\/data\/lunarfrontier\.db/.test(shardDep));
check('shard: Prometheus scrape annotations', /prometheus\.io\/scrape: "true"/.test(shardDep));

const pvc = read('deploy/k8s/pvc.yaml');
check('pvc: ReadWriteOnce access mode', /accessModes:[\s\S]*?- ReadWriteOnce/.test(pvc));

const services = read('deploy/k8s/service.yaml');
check('services: shard Service on 3030', /name: lunar-shard[\s\S]*?port: 3030/.test(services));
check('services: web Service on 80', /name: lunar-web[\s\S]*?port: 80/.test(services));

const ingress = read('deploy/k8s/ingress.yaml');
check('ingress: kind Ingress (networking.k8s.io/v1)', /^apiVersion: networking\.k8s\.io\/v1$/m.test(ingress) && /^kind: Ingress$/m.test(ingress));
check('ingress: TLS secret declared', /tls:[\s\S]*?secretName: lunar-frontier-tls/.test(ingress));
check('ingress: WebSocket proxy_http_version 1.1', /proxy-http-version: "1\.1"/.test(ingress));
check('ingress: proxy-read-timeout 3600s', /proxy-read-timeout: "3600"/.test(ingress));
check('ingress: proxy-send-timeout 3600s', /proxy-send-timeout: "3600"/.test(ingress));
check('ingress: /ws routed to shard service', /path: \/ws[\s\S]*?name: lunar-shard/.test(ingress));
check('ingress: / falls back to web service', /path: \/[\s\S]*?name: lunar-web/.test(ingress));
check('ingress: CORS enabled with https-only origin', /enable-cors: "true"/.test(ingress) && /cors-allow-origin: "https:\/\//.test(ingress));

const litestreamCm = read('deploy/k8s/configmap-litestream.yaml');
check('litestream configmap replicates /data/lunarfrontier.db to s3', /path: \/data\/lunarfrontier\.db/.test(litestreamCm) && /bucket: "\$\{LITESTREAM_REPLICA_BUCKET\}"/.test(litestreamCm));

const kustomization = read('deploy/k8s/kustomization.yaml');
const listed = [...kustomization.matchAll(/^  - (\S+\.yaml)$/gm)].map((m) => m[1]);
check('kustomization lists >= 5 resources', listed.length >= 5, listed.join(','));
for (const rel of listed) {
  check(`kustomization resource exists: ${rel}`, fs.existsSync(path.join(K8S, rel)));
}

// ---------------------------------------------------------------------------
// 5. YAML well-formedness + secret hygiene
// ---------------------------------------------------------------------------
console.log('[5/5] YAML well-formedness (PyYAML) & secret hygiene');
const yamlFiles = fs.readdirSync(K8S).filter((f) => f.endsWith('.yaml')).sort();
check('secret.example.yaml present', fs.existsSync(path.join(K8S, 'secret.example.yaml')));
const secretExample = read('deploy/k8s/secret.example.yaml');
const secretValues = [...secretExample.matchAll(/^\s{2}([A-Z_]+):\s*(.*)$/gm)];
check(
  'secret template holds only CHANGE_ME/empty placeholders',
  secretValues.length > 0 &&
    secretValues.every((m) => /^(CHANGE_ME.*|"")$/.test((m[2] ?? '').trim())),
);
try {
  const out = execFileSync(
    'python3',
    [
      '-c',
      `
import sys, yaml
files = sys.argv[1:]
for f in files:
    docs = list(yaml.safe_load_all(open(f)))
    kinds = [d.get('kind', '?') for d in docs if isinstance(d, dict)]
    print(f + ' -> ' + ','.join(kinds))
print('YAML_OK')
`,
      ...yamlFiles.map((f) => path.join(K8S, f)),
      path.join(DEPLOY, 'litestream.yml'),
    ],
    { encoding: 'utf8' },
  );
  check(`all ${yamlFiles.length + 1} YAML files parse (PyYAML)`, out.includes('YAML_OK'), out);
  console.log(out.split('\n').filter((l) => l && !l.startsWith('YAML_OK')).map((l) => `      ${l}`).join('\n'));
} catch (err) {
  check('all YAML files parse (PyYAML)', false, String(err));
}

// ---------------------------------------------------------------------------
if (failures > 0) {
  console.error(`\n❌ Spec 47 Phase 4 smoke FAILED: ${failures} assertion(s).`);
  process.exit(1);
}
console.log('\n✅ Spec 47 Phase 4 smoke PASSED: container, K8s, Litestream, and VITE_WS_URL contracts verified headlessly.');
