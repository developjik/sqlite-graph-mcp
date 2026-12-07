import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MARKER = '<!-- dependabot-impact-assessment -->';
const RISK_PREFIX = 'dependabot-impact:';
const HUMAN_LABEL = 'needs-human-review';
const repo = process.env.GITHUB_REPOSITORY;
const prNumber = process.env.PR_NUMBER;

if (!repo || !prNumber) {
  console.error('GITHUB_REPOSITORY and PR_NUMBER are required');
  process.exit(1);
}

function gh(args, input) {
  return execFileSync('gh', args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 20 * 1024 * 1024,
  });
}

function api(endpoint, { method = 'GET', body, raw = false } = {}) {
  const args = ['api', endpoint, '--method', method];
  if (raw) args.push('-H', 'Accept: application/vnd.github.raw');
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, body === undefined ? undefined : JSON.stringify(body));
  return raw ? out : JSON.parse(out);
}

function apiPaged(endpoint, limit = 300) {
  const results = [];
  for (let page = 1; results.length < limit && page <= 5; page += 1) {
    const batch = api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    results.push(...batch);
    if (batch.length < 100) break;
  }
  return results.slice(0, limit);
}

function contentPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function fetchText(targetRepo, path, ref) {
  try {
    return api(`repos/${targetRepo}/contents/${contentPath(path)}?ref=${encodeURIComponent(ref)}`, { raw: true });
  } catch {
    return null;
  }
}

function fetchJson(targetRepo, path, ref) {
  const text = fetchText(targetRepo, path, ref);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function versionParts(value) {
  if (!value) return null;
  const match = String(value).match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
  };
}

function sameVersion(a, b) {
  const av = versionParts(a);
  const bv = versionParts(b);
  return Boolean(av && bv && av.major === bv.major && av.minor === bv.minor && av.patch === bv.patch);
}

function isMajorChange(from, to) {
  const a = versionParts(from);
  const b = versionParts(to);
  return Boolean(a && b && b.major > a.major);
}

function dependencySections(pkg) {
  const result = new Map();
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, spec] of Object.entries(pkg?.[section] ?? {})) {
      result.set(name, { spec, section });
    }
  }
  return result;
}

function versionPrecision(value) {
  const match = String(value ?? '').match(/\d+(?:\.\d+)*/);
  return match ? match[0].split('.').length : 0;
}

function addUpdate(map, update) {
  const key = `${update.ecosystem}:${update.name}`;
  if (!map.has(key)) {
    map.set(key, update);
    return;
  }
  const old = map.get(key);
  const oldPrecision = versionPrecision(old.from) + versionPrecision(old.to);
  const newPrecision = versionPrecision(update.from) + versionPrecision(update.to);
  if (newPrecision >= oldPrecision) map.set(key, { ...old, ...update, ambiguous: oldPrecision !== newPrecision });
}

function comparePackageManifests(basePkg, headPkg, updates) {
  const baseDeps = dependencySections(basePkg);
  const headDeps = dependencySections(headPkg);
  for (const name of new Set([...baseDeps.keys(), ...headDeps.keys()])) {
    const before = baseDeps.get(name)?.spec;
    const after = headDeps.get(name)?.spec;
    if (!before || !after || before === after) continue;
    addUpdate(updates, {
      ecosystem: 'npm',
      name,
      from: before,
      to: after,
      major: isMajorChange(before, after),
      direct: true,
      production: (headDeps.get(name)?.section ?? baseDeps.get(name)?.section) === 'dependencies',
    });
  }
}

function parseDependabotCommits(commits, changedPaths, updates) {
  const fallbackEcosystem = changedPaths.some((path) => path.startsWith('.github/workflows/'))
    ? 'github-actions'
    : changedPaths.some((path) => /package(-lock)?\.json$/.test(path))
      ? 'npm'
      : changedPaths.some((path) => /Cargo\.(toml|lock)$/.test(path))
        ? 'cargo'
        : 'unknown';
  const pattern = /(?:^|\n)\s*(?:chore\([^)]*\):\s*)?(?:bump|updates)\s+`?(.+?)`?\s+from\s+([^\s]+)\s+to\s+([^\s]+)/gi;
  for (const commit of commits) {
    const message = commit?.commit?.message ?? '';
    for (const match of message.matchAll(pattern)) {
      const name = match[1].trim();
      const from = match[2].replace(/^v/, '');
      const to = match[3].replace(/^v/, '');
      addUpdate(updates, {
        ecosystem: fallbackEcosystem,
        name,
        from,
        to,
        major: isMajorChange(from, to),
        direct: true,
        production: fallbackEcosystem !== 'npm' ? true : undefined,
      });
    }
  }
}

function inspectWorkflowUses(baseText, headText, updates) {
  const extract = (text) => {
    const result = new Map();
    if (!text) return result;
    const pattern = /uses:\s*([^\s@#]+)@([^\s#]+)(?:\s*#\s*v?(\d+(?:\.\d+)*))?/g;
    for (const match of text.matchAll(pattern)) {
      result.set(match[1], { ref: match[2], version: match[3] ?? match[2] });
    }
    return result;
  };
  const baseUses = extract(baseText);
  const headUses = extract(headText);
  for (const name of new Set([...baseUses.keys(), ...headUses.keys()])) {
    const before = baseUses.get(name);
    const after = headUses.get(name);
    if (!before || !after || before.ref === after.ref) continue;
    addUpdate(updates, {
      ecosystem: 'github-actions',
      name,
      from: before.version,
      to: after.version,
      major: isMajorChange(before.version, after.version),
      direct: true,
      production: true,
    });
  }
}

function inspectLockfile(baseLock, headLock) {
  const findings = [];
  if (!headLock) {
    findings.push({ severity: 'high', message: 'package-lock.json을 읽지 못했습니다.' });
    return findings;
  }
  const root = headLock.packages?.[''];
  if (!root) findings.push({ severity: 'high', message: 'lockfile 루트 packages[""] 정보가 없습니다.' });
  return findings;
}

function lockConsistency(basePkg, headPkg, baseLock, headLock, changedPaths) {
  const findings = inspectLockfile(baseLock, headLock);
  const pkgChanged = changedPaths.some((path) => path.endsWith('package.json'));
  const lockChanged = changedPaths.some((path) => path.endsWith('package-lock.json'));
  if (pkgChanged && !lockChanged) {
    findings.push({ severity: 'high', message: 'package.json은 변경됐지만 package-lock.json은 변경되지 않았습니다.' });
  }
  if (headPkg && headLock?.packages?.['']) {
    const lockRoot = headLock.packages[''];
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(headPkg[section] ?? {})) {
        const lockSpec = lockRoot[section]?.[name];
        if (lockSpec !== spec) {
          findings.push({ severity: 'high', message: `lockfile 루트 ${section}.${name} (${lockSpec ?? '없음'})이 package.json (${spec})과 다릅니다.` });
        }
        if (!headLock.packages?.[`node_modules/${name}`]?.version) {
          findings.push({ severity: 'high', message: `lockfile에 node_modules/${name} resolved version이 없습니다.` });
        }
      }
    }
  }
  return findings;
}

const NATIVE_PACKAGES = new Set([
  'better-sqlite3', 'sqlite3', 'sharp', 'bcrypt', 'canvas', 'node-sass', 'farmhash',
  'grpc', 'leveldown', 'libxmljs', 'node-expat', 'onnxruntime-node', 're2', 'tree-sitter',
]);

function inspectNative(updates, headLock) {
  const directNative = [...updates.values()].filter((update) => update.ecosystem === 'npm' && NATIVE_PACKAGES.has(update.name));
  const installScriptPackages = [];
  if (headLock?.packages) {
    for (const update of updates.values()) {
      if (update.ecosystem !== 'npm') continue;
      const entry = headLock.packages[`node_modules/${update.name}`];
      if (entry?.hasInstallScript) installScriptPackages.push(update.name);
    }
  }
  return [...new Set([...directNative.map((update) => update.name), ...installScriptPackages])];
}

function nodeVersionsFromWorkflows() {
  const dir = '.github/workflows';
  if (!existsSync(dir)) return [];
  const versions = new Set();
  for (const file of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    for (const line of text.split('\n')) {
      const single = line.match(/node-version:\s*['"]?([0-9]+(?:\.[0-9x]+){0,2})['"]?/);
      if (single) versions.add(single[1]);
      const matrix = line.match(/node:\s*\[([^\]]+)\]/);
      if (matrix) {
        for (const item of matrix[1].split(',')) {
          const version = item.trim().replace(/^['"]|['"]$/g, '');
          if (/^\d/.test(version)) versions.add(version);
        }
      }
    }
  }
  if (existsSync('.nvmrc')) {
    const nvmrc = readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '');
    if (/^\d/.test(nvmrc)) versions.add(nvmrc);
  }
  return [...versions];
}

function minimumMajor(range) {
  const match = String(range ?? '').match(/>=\s*v?(\d+)/);
  if (match) return Number(match[1]);
  const first = String(range ?? '').match(/\d+/);
  return first ? Number(first[0]) : null;
}

function npmEngines(name, version) {
  try {
    const out = execFileSync('npm', ['view', `${name}@${version}`, 'engines', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    }).trim();
    if (!out) return null;
    const parsed = JSON.parse(out);
    return typeof parsed === 'string' ? { node: parsed } : parsed;
  } catch {
    return null;
  }
}

function inspectNodeMatrix(updates, basePkg) {
  const matrix = nodeVersionsFromWorkflows();
  const packageEngine = basePkg?.engines?.node ?? null;
  const observations = [];
  const incompatibilities = [];
  const majors = [...new Set(matrix.map((v) => Number(String(v).split('.')[0])).filter(Boolean))];
  const baselineMajor = minimumMajor(packageEngine);
  if (!majors.length && baselineMajor) majors.push(baselineMajor);
  const target = [...updates.values()]
    .filter((update) => update.ecosystem === 'npm' && update.direct && update.production !== false)
    .slice(0, 12);
  for (const update of target) {
    const engines = npmEngines(update.name, update.to);
    const requiredMajor = minimumMajor(engines?.node);
    if (engines?.node) observations.push(`${update.name}@${update.to}: Node ${engines.node}`);
    if (requiredMajor && majors.length) {
      const unsupported = majors.filter((major) => major < requiredMajor);
      if (unsupported.length) {
        incompatibilities.push(`${update.name}@${update.to} requires Node ${engines.node}; CI/support matrix includes ${unsupported.join(', ')}`);
      }
    }
  }
  return {
    matrix,
    packageEngine,
    observations,
    incompatibilities,
  };
}

function rustMatrixRisk(changedPaths) {
  const cargoChanged = changedPaths.some((path) => /Cargo\.(toml|lock)$/.test(path));
  if (!cargoChanged) return { applicable: false, message: 'Cargo 변경 없음' };
  return { applicable: true, message: 'Cargo 변경 감지: Rust toolchain/MSRV 확인 필요' };
}

function gitStdout(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

function inspectFreshness() {
  const checkoutSha = gitStdout(['rev-parse', 'HEAD']);
  const result = {
    checkoutSha,
    remoteDefaultBranch: 'unknown',
    remoteDefaultSha: null,
    checkoutAhead: null,
    checkoutBehind: null,
    freshness: 'unknown',
    final: false,
    message: 'checkout 또는 remote default branch SHA를 확인하지 못해 freshness를 판정할 수 없습니다.',
  };
  try {
    const repoInfo = api(`repos/${repo}`);
    result.remoteDefaultBranch = repoInfo.default_branch ?? 'unknown';
    const branch = api(`repos/${repo}/branches/${encodeURIComponent(result.remoteDefaultBranch)}`);
    result.remoteDefaultSha = branch.commit?.sha ?? null;
  } catch (error) {
    result.message = `remote default branch 조회 실패: ${error.message.split('\n')[0]}`;
    return result;
  }
  if (!checkoutSha || !result.remoteDefaultSha) return result;
  if (checkoutSha === result.remoteDefaultSha) {
    result.checkoutAhead = 0;
    result.checkoutBehind = 0;
    result.freshness = 'current';
    result.final = true;
    result.message = 'checkout이 remote default branch와 동일합니다.';
    return result;
  }
  try {
    const comparison = api(`repos/${repo}/compare/${checkoutSha}...${result.remoteDefaultSha}`);
    result.checkoutBehind = comparison.ahead_by ?? null;
    result.checkoutAhead = comparison.behind_by ?? null;
    if (result.checkoutBehind === 0 && result.checkoutAhead === 0) {
      result.freshness = 'current';
      result.final = true;
      result.message = 'checkout과 remote default branch의 비교 결과 차이가 없습니다.';
    } else if ((result.checkoutBehind ?? 0) > 0 && result.checkoutAhead === 0) {
      result.freshness = 'stale';
      result.final = false;
      result.message = 'remote default branch가 checkout보다 ahead입니다. 이 결과는 확정 판정이 아니며 current main을 원격 스냅샷 또는 CI checkout 기준으로 다시 확인해야 합니다.';
    } else {
      result.freshness = 'unknown';
      result.final = false;
      result.message = 'checkout과 remote default branch가 분기했거나 비교 방향을 확정할 수 없습니다. 확정 판정으로 사용하지 않습니다.';
    }
  } catch (error) {
    result.message = `checkout/default branch 비교 실패: ${error.message.split('\n')[0]}`;
  }
  return result;
}

function riskLevel({ updates, nativePackages, lockFindings, nodeInfo, rustInfo }) {
  const majorUpdates = [...updates.values()].filter((update) => update.major);
  if (lockFindings.some((finding) => finding.severity === 'high')) return 'high';
  if (nodeInfo.incompatibilities.length) return 'high';
  if (majorUpdates.length) return 'high';
  if (nativePackages.length) return 'medium';
  if (rustInfo.applicable) return 'medium';
  if (updates.size > 4) return 'medium';
  return 'low';
}

function escapeCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', '<br>');
}

function renderReport({ pr, updates, nativePackages, lockFindings, lockApplicable, nodeInfo, rustInfo, risk, freshnessInfo }) {
  const rows = [...updates.values()].map((update) => (
    `| ${escapeCell(update.ecosystem)} | ${escapeCell(update.name)} | ${escapeCell(update.from)} → ${escapeCell(update.to)} | ${update.major ? 'yes' : 'no'} | ${update.direct ? 'direct' : 'transitive/unknown'} |`
  ));
  if (!rows.length) rows.push('| - | 변경된 직접 의존성을 식별하지 못함 | - | unknown | unknown |');
  const lockText = !lockApplicable
    ? '- 해당 없음: npm manifest/lockfile 변경이 없습니다.'
    : lockFindings.length
      ? lockFindings.map((finding) => `- ❌ ${finding.message}`).join('\n')
      : '- ✅ package.json과 lockfile의 직접 의존성 범위 및 resolved entry가 일치합니다.';
  const nodeText = [
    `- CI/support matrix: ${nodeInfo.matrix.length ? nodeInfo.matrix.join(', ') : '감지 못함'}`,
    `- package engines: ${nodeInfo.packageEngine ?? '없음'}`,
    ...(nodeInfo.observations.length ? nodeInfo.observations.map((item) => `- 의존성 엔진: ${item}`) : ['- 의존성 엔진: 조회 실패 또는 추가 제약 없음']),
    ...(nodeInfo.incompatibilities.length ? nodeInfo.incompatibilities.map((item) => `- ❌ ${item}`) : ['- ✅ 감지된 Node matrix 충돌 없음']),
  ].join('\n');
  const human = risk === 'high'
    ? `**이 PR은 high-risk로 분류되어 \`${HUMAN_LABEL}\` 사람 판단 큐 대상입니다. Dependabot CI가 녹색이어도 사람이 major/native/lockfile/matrix 위험을 확인한 뒤 머지해야 합니다.**`
    : risk === 'medium'
      ? '이 PR은 medium-risk입니다. 네이티브·툴체인·다중 업데이트 영향을 사람이 빠르게 확인하는 것을 권장합니다.'
      : '이 PR은 low-risk입니다. CI 녹색과 변경 내용 확인 후 일반 Dependabot 트리아지를 따릅니다.';
  const freshnessRows = `| checkout SHA | \`${freshnessInfo.checkoutSha ?? 'unknown'}\` |
| remote default branch | \`${freshnessInfo.remoteDefaultBranch}\` |
| remote default SHA | \`${freshnessInfo.remoteDefaultSha ?? 'unknown'}\` |
| checkout ahead/behind | ahead ${freshnessInfo.checkoutAhead ?? 'unknown'} / behind ${freshnessInfo.checkoutBehind ?? 'unknown'} |
| freshness 판정 | **${freshnessInfo.freshness}** — ${freshnessInfo.message} |`;
  const freshnessNotice = freshnessInfo.freshness === 'stale'
    ? `> [!WARNING]\n> remote default branch가 checkout보다 ahead입니다. 이 결과는 **확정 판정이 아니며**, current main을 원격 스냅샷 또는 CI checkout 기준으로 다시 확인해야 합니다.`
    : freshnessInfo.freshness === 'unknown'
      ? `> [!WARNING]\n> checkout freshness를 확정할 수 없습니다. 이 결과는 **확정 판정이 아니며**, current main 재확인이 필요합니다.`
      : '> checkout이 remote default branch 기준 current입니다.';
  return `${MARKER}
## Dependabot 영향도 분류: ${risk.toUpperCase()}

${freshnessNotice}

${human}

### Checkout freshness
| 항목 | 값 |
|---|---|
${freshnessRows}

### 분류 요약
| 항목 | 결과 |
|---|---|
| major 업데이트 | ${[...updates.values()].some((update) => update.major) ? '있음' : '없음'} |
| 네이티브 모듈 | ${nativePackages.length ? nativePackages.join(', ') : '없음'} |
| lockfile 일관성 | ${lockApplicable ? (lockFindings.length ? '불일치/확인 실패' : '일치') : '해당 없음'} |
| Node/Rust matrix 위험 | ${nodeInfo.incompatibilities.length || rustInfo.applicable ? '확인 필요' : '낮음'} |

### 식별된 업데이트
| ecosystem | dependency | change | major | scope |
|---|---|---|---|---|
${rows.join('\n')}

### lockfile 일관성
${lockText}

### Node/Rust matrix
${nodeText}
- Rust: ${rustInfo.message}

### 판정 근거
- high: major 업데이트, lockfile 불일치, Node matrix 충돌 중 하나 이상
- medium: 네이티브 모듈 또는 툴체인 변경, 다중 업데이트
- low: 위 고위험/중위험 신호가 없는 minor·patch 업데이트

분류 시각: ${new Date().toISOString()} · PR #${pr.number} · ${pr.title}`;
}

function ensureLabel(name, color, description) {
  try {
    api(`repos/${repo}/labels/${encodeURIComponent(name)}`);
  } catch {
    try {
      api(`repos/${repo}/labels`, { method: 'POST', body: { name, color, description } });
    } catch (error) {
      if (!String(error.stdout).includes('already_exists')) throw error;
    }
  }
}

function replaceLabels(pr, risk) {
  const riskLabel = `${RISK_PREFIX}${risk}-risk`;
  ensureLabel(`${RISK_PREFIX}low-risk`, '0e8a16', 'Dependabot impact classified as low risk');
  ensureLabel(`${RISK_PREFIX}medium-risk`, 'fbca04', 'Dependabot impact classified as medium risk');
  ensureLabel(`${RISK_PREFIX}high-risk`, 'd93f0b', 'Dependabot impact classified as high risk');
  ensureLabel(HUMAN_LABEL, 'b60205', 'Requires explicit human judgement before merge');
  const existing = pr.labels.map((label) => label.name);
  const kept = existing.filter((name) => !name.startsWith(RISK_PREFIX) && name !== HUMAN_LABEL);
  const next = [...kept, riskLabel];
  if (risk === 'high') next.push(HUMAN_LABEL);
  api(`repos/${repo}/issues/${pr.number}/labels`, { method: 'PUT', body: { labels: next } });
  return { riskLabel, labels: next };
}

function upsertComment(pr, report) {
  const comments = apiPaged(`repos/${repo}/issues/${pr.number}/comments`, 300);
  const existing = comments.find((comment) => comment.body?.includes(MARKER));
  if (existing) {
    api(`repos/${repo}/issues/comments/${existing.id}`, { method: 'PATCH', body: { body: report } });
    return existing.url ?? existing.html_url;
  }
  const created = api(`repos/${repo}/issues/${pr.number}/comments`, { method: 'POST', body: { body: report } });
  return created.html_url;
}

const pr = api(`repos/${repo}/pulls/${prNumber}`);
const files = apiPaged(`repos/${repo}/pulls/${prNumber}/files`, 300);
const commits = apiPaged(`repos/${repo}/pulls/${prNumber}/commits`, 100);
const changedPaths = files.map((file) => file.filename);
const headRepo = pr.head?.repo?.full_name ?? repo;
const baseRepo = pr.base?.repo?.full_name ?? repo;
const updates = new Map();

comparePackageManifests(
  fetchJson(baseRepo, 'package.json', pr.base.sha),
  fetchJson(headRepo, 'package.json', pr.head.sha),
  updates,
);
parseDependabotCommits(commits, changedPaths, updates);
for (const path of changedPaths.filter((item) => item.startsWith('.github/workflows/') && /\.ya?ml$/.test(item))) {
  inspectWorkflowUses(fetchText(baseRepo, path, pr.base.sha), fetchText(headRepo, path, pr.head.sha), updates);
}

const basePkg = fetchJson(baseRepo, 'package.json', pr.base.sha);
const headPkg = fetchJson(headRepo, 'package.json', pr.head.sha);
const baseLock = fetchJson(baseRepo, 'package-lock.json', pr.base.sha);
const headLock = fetchJson(headRepo, 'package-lock.json', pr.head.sha);
const lockApplicable = changedPaths.some((path) => /package(-lock)?\.json$/.test(path));
const lockFindings = lockApplicable
  ? lockConsistency(basePkg, headPkg, baseLock, headLock, changedPaths)
  : [];
const nativePackages = inspectNative(updates, headLock);
const nodeInfo = inspectNodeMatrix(updates, basePkg);
const rustInfo = rustMatrixRisk(changedPaths);
const risk = riskLevel({ updates, nativePackages, lockFindings, nodeInfo, rustInfo });
const freshnessInfo = inspectFreshness();
const report = renderReport({ pr, updates, nativePackages, lockFindings, lockApplicable, nodeInfo, rustInfo, risk, freshnessInfo });
const dryRun = process.env.DRY_RUN === '1';
const { riskLabel } = dryRun ? { riskLabel: `${RISK_PREFIX}${risk}-risk` } : replaceLabels(pr, risk);
const commentUrl = dryRun ? null : upsertComment(pr, report);

console.log(JSON.stringify({
  pr: pr.html_url,
  risk,
  riskLabel,
  humanReview: risk === 'high',
  updates: [...updates.values()],
  nativePackages,
  lockFindings,
  nodeInfo,
  freshness: freshnessInfo,
  commentUrl,
  dryRun,
  reportPreview: dryRun ? report : undefined,
}, null, 2));
