#!/usr/bin/env node
/**
 * 构建智序独立运行时（可分发子集）。
 *
 *   node zhixu/scripts/build-runtime.mjs --out <空目录> [--skip-build]
 *
 * 流程：build:lib:host → pnpm deploy @zhixu/runtime（含 optional 依赖）→ 后处理
 * （写包内 tsconfig.json、runtime.json，随包复制根 LICENSE/THIRD_PARTY_NOTICES.md、
 * zhixu/LICENSE 与 vendor 的外部许可文本，扁平化链接，做许可覆盖校验并生成
 * LICENSE-ATTRIBUTION.json，打印体积并自检 `--version`）。
 * 产出的目录是自包含的：node <out>/node_modules/@zhixu/harness/bin/zhixu.mjs --profile acp
 * 只依赖外部的 Node 运行时本身，不需要 monorepo 或 pnpm。
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const outArg = valueOf('--out');
if (!outArg) {
  console.error('usage: node zhixu/scripts/build-runtime.mjs --out <empty-dir> [--skip-build]');
  process.exit(2);
}
const out = resolve(outArg);
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error(`[runtime] output directory must be empty: ${out}`);
  process.exit(2);
}
mkdirSync(out, { recursive: true });

function runPnpm(pnpmArgs, label) {
  console.log(`[runtime] ${label}: pnpm ${pnpmArgs.join(' ')}`);
  const result =
    process.platform === 'win32'
      ? spawnSync(
          `pnpm ${pnpmArgs.map((a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)).join(' ')}`,
          { cwd: ROOT, stdio: 'inherit', shell: true },
        )
      : spawnSync('pnpm', pnpmArgs, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`[runtime] ${label} failed (exit ${result.status ?? 'signal'})`);
    process.exit(result.status ?? 1);
  }
}

// 1. host 库（tsc -b host + tsdown）。部署出来的 @deepseek-ai/* 包靠 lib/ 运行，不能省。
if (!args.includes('--skip-build')) {
  runPnpm(['run', 'build:lib:host'], 'build host libraries');
}

// 2. 部署 @zhixu/runtime 的生产依赖闭包。
//    - forceLegacyDeploy：pnpm 11 的新 deploy 不能可靠带出 workspace peer；
//    - --optional：legacy deploy 默认漏掉平台可选依赖（如 esbuild 的 @esbuild/win32-x64）。
runPnpm(
  ['--config.forceLegacyDeploy=true', '--filter', '@zhixu/runtime', 'deploy', out, '--prod', '--optional'],
  'deploy runtime',
);

// 3. 后处理。
const harnessDir = realpathSync(join(out, 'node_modules', '@zhixu', 'harness'));
const bin = join(harnessDir, 'bin', 'zhixu.mjs');
if (!existsSync(bin)) {
  console.error(`[runtime] deployed harness is missing bin/zhixu.mjs: ${harnessDir}`);
  process.exit(1);
}
// tsx 直接从 TS 源码运行 monorepo 包；分发包里没有仓库根 tsconfig，用包内最小配置。
writeFileSync(
  join(harnessDir, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2024',
        module: 'esnext',
        moduleResolution: 'bundler',
        allowImportingTsExtensions: true,
        noEmit: true,
      },
    },
    null,
    2,
  ) + '\n',
);
// package.json 的 files 已裁掉测试；保险起见再清一次部署目录里可能残留的测试/基准目录。
for (const dirName of ['test', 'bench']) {
  const leftover = join(harnessDir, dirName);
  if (existsSync(leftover)) rmSync(leftover, { recursive: true, force: true });
}

const harnessPkg = JSON.parse(readFileSync(join(harnessDir, 'package.json'), 'utf8'));
const version = String(harnessPkg.version ?? '');
const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim() ?? '';
writeFileSync(
  join(out, 'runtime.json'),
  JSON.stringify({ name: '@zhixu/runtime', version, commit, builtAt: new Date().toISOString() }, null, 2) + '\n',
);

// 许可声明随运行时分发：智序是 DeepSeek Harness（MIT, Copyright (c) 2026 DeepSeek）的 fork，
// 副本必须保留上游 LICENSE 与生成的 THIRD_PARTY_NOTICES.md（ZHIXU.md §19）。
for (const attributionFile of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  const source = join(ROOT, attributionFile);
  if (!existsSync(source) || statSync(source).size === 0) {
    console.error(`[runtime] missing or empty attribution file at repository root: ${attributionFile}`);
    process.exit(1);
  }
  copyFileSync(source, join(out, attributionFile));
}

// 智序自有代码（zhixu/ 下 9 个 @zhixu/* 工作区包）的 MIT 文本，与上游 DeepSeek 根 LICENSE 并列。
const zhixuLicenseSource = join(ROOT, 'zhixu', 'LICENSE');
if (!existsSync(zhixuLicenseSource) || statSync(zhixuLicenseSource).size === 0) {
  console.error('[runtime] missing or empty zhixu/LICENSE for @zhixu/* packages');
  process.exit(1);
}
copyFileSync(zhixuLicenseSource, join(out, 'LICENSE.zhixu'));

// 上游 monorepo 子包发布时漏带的许可文本，按 name@version 人工核实后 vendor（每份附 SOURCE.json）。
const vendoredLicensesDir = join(ROOT, 'zhixu', 'runtime-licenses');
function copyLicenseTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) copyLicenseTree(src, dst);
    else if (entry.isFile()) copyFileSync(src, dst);
  }
}
if (existsSync(vendoredLicensesDir)) {
  for (const entry of readdirSync(vendoredLicensesDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      copyLicenseTree(join(vendoredLicensesDir, entry.name), join(out, 'THIRD_PARTY_LICENSES', entry.name));
    }
  }
}

function walk(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = walk(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(full).size;
    }
  }
  return { files, bytes };
}
const stats = walk(out);

// 4. 自检：部署版必须能报出版本号。
const versionCheck = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
const reported = (versionCheck.stdout ?? '').trim();
if (versionCheck.status !== 0 || reported !== version) {
  console.error(
    `[runtime] self-check failed: zhixu --version exited ${versionCheck.status}, stdout=${JSON.stringify(reported)}, stderr=${JSON.stringify((versionCheck.stderr ?? '').slice(-400))}`,
  );
  process.exit(1);
}
console.log(
  `[runtime] ok: ${version} (${commit || 'unknown'}) → ${out} — ${(stats.bytes / 1024 / 1024).toFixed(1)} MB, ${stats.files} files`,
);

// 5. 扁平化 pnpm 链接，产出可被 NSIS 打包的自包含文件树。
//    pnpm deploy 会留下目录链接（部分指向 monorepo 的 vendor/、native/ 等外部工作区目录），
//    NSIS 的 File /r 会解引用链接并跟随环。这里把所有链接转成真实目录，外部目标包复制进
//    node_modules/.pnpm/__external_<key>/node_modules/<name>，链接清单写入 junctions.json，
//    安装后由随包的 ensure-links.mjs 用 cmd mklink /J 重建。
const toPosix = (p) => p.split('\\').join('/');
function copyPackage(fromDir, toDir) {
  mkdirSync(toDir, { recursive: true });
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const from = join(fromDir, entry.name);
    const to = join(toDir, entry.name);
    const st = lstatSync(from);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyPackage(from, to);
    else if (st.isFile()) copyFileSync(from, to);
  }
}
const links = [];
const externalCache = new Map();
function mapExternalTarget(absTarget) {
  if (externalCache.has(absTarget)) return externalCache.get(absTarget);
  const pjPath = join(absTarget, 'package.json');
  if (!existsSync(pjPath)) throw new Error(`external link target has no package.json: ${absTarget}`);
  const pj = JSON.parse(readFileSync(pjPath, 'utf8'));
  if (!pj.name) throw new Error(`external package missing name: ${absTarget}`);
  const key = toPosix(relative(ROOT, absTarget)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'x';
  const destRel = `node_modules/.pnpm/__external_${key}/node_modules/${pj.name}`;
  const destAbs = join(out, destRel.split('/').join('\\'));
  if (!existsSync(join(destAbs, 'package.json'))) copyPackage(absTarget, destAbs);
  externalCache.set(absTarget, destRel);
  return destRel;
}
function flatten(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const from = join(dir, entry.name);
    const rel = toPosix(relative(out, from));
    const st = lstatSync(from);
    if (st.isSymbolicLink()) {
      const absTarget = resolve(dirname(from), readlinkSync(from));
      const inside = absTarget.toLowerCase().startsWith(out.toLowerCase() + '\\') || absTarget.toLowerCase() === out.toLowerCase();
      const targetRel = inside ? toPosix(relative(out, absTarget)) : mapExternalTarget(absTarget);
      links.push({ path: rel, target: targetRel });
      unlinkSync(from);
    } else if (st.isDirectory()) {
      flatten(from);
    }
  }
}
flatten(out);
links.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
writeFileSync(join(out, 'junctions.json'), JSON.stringify(links, null, 2) + '\n', 'utf8');
const ensureTemplate = join(ROOT, 'zhixu', 'scripts', 'ensure-runtime-links.mjs');
if (!existsSync(ensureTemplate)) {
  console.error(`[runtime] missing ensure-links template: ${ensureTemplate}`);
  process.exit(1);
}
copyFileSync(ensureTemplate, join(out, 'ensure-links.mjs'));

// 6. 许可覆盖校验（最终扁平树）：每个包必须能归因到随包 LICENSE、上游根 MIT、
//    zhixu/LICENSE、vendor 文本或上游 NOTICES；出现未覆盖包直接构建失败（fail-closed）。
const PACKAGE_LICENSE_FILE_RE = /^(licen[cs]e|licence|copying|notice|authors)/i;
function collectDeployedPackageDirs() {
  const packageDirs = [];
  const pnpmStore = join(out, 'node_modules', '.pnpm');
  if (!existsSync(pnpmStore)) return packageDirs;
  for (const entry of readdirSync(pnpmStore, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const virtualNm = join(pnpmStore, entry.name, 'node_modules');
    let items;
    try {
      items = readdirSync(virtualNm, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (!item.isDirectory()) continue;
      if (item.name.startsWith('@')) {
        for (const scoped of readdirSync(join(virtualNm, item.name), { withFileTypes: true })) {
          if (scoped.isDirectory()) packageDirs.push(join(virtualNm, item.name, scoped.name));
        }
      } else {
        packageDirs.push(join(virtualNm, item.name));
      }
    }
  }
  return packageDirs;
}
const vendoredLicenseKeys = existsSync(vendoredLicensesDir)
  ? readdirSync(vendoredLicensesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  : [];
const attributionPackages = [];
const uncoveredPackages = [];
const seenPackageKeys = new Set();
for (const pkgDir of collectDeployedPackageDirs()) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  if (!pkg.name || !pkg.version) continue;
  const packageKey = `${pkg.name}@${pkg.version}`;
  if (seenPackageKeys.has(packageKey)) continue;
  seenPackageKeys.add(packageKey);
  let shippedLicenseFiles = [];
  try {
    shippedLicenseFiles = readdirSync(pkgDir).filter((name) => PACKAGE_LICENSE_FILE_RE.test(name));
  } catch {}
  let attributionStatus;
  if (shippedLicenseFiles.length > 0) attributionStatus = 'bundled';
  else if (pkg.name.startsWith('@deepseek-ai/')) attributionStatus = 'root-mit';
  else if (pkg.name.startsWith('@zhixu/')) attributionStatus = 'zhixu-mit';
  else if (vendoredLicenseKeys.includes(packageKey.replace('/', '__'))) attributionStatus = 'vendored';
  else if (packageKey === 'dsh-python-runtime-closure@0.0.1') attributionStatus = 'upstream-notices';
  else {
    attributionStatus = 'uncovered';
    uncoveredPackages.push(packageKey);
  }
  attributionPackages.push({
    name: pkg.name,
    version: pkg.version,
    license: pkg.license ?? null,
    attribution: attributionStatus,
    shippedLicenseFiles,
  });
}
if (uncoveredPackages.length > 0) {
  console.error(
    `[runtime] ${uncoveredPackages.length} package(s) lack traceable license attribution; vendor their texts under zhixu/runtime-licenses/: ${uncoveredPackages.join(', ')}`,
  );
  process.exit(1);
}
const attributionCounts = {};
for (const pkg of attributionPackages) {
  attributionCounts[pkg.attribution] = (attributionCounts[pkg.attribution] ?? 0) + 1;
}
writeFileSync(
  join(out, 'LICENSE-ATTRIBUTION.json'),
  JSON.stringify(
    {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      runtimeVersion: version,
      total: attributionPackages.length,
      counts: attributionCounts,
      packages: attributionPackages,
    },
    null,
    2,
  ) + '\n',
);
console.log(
  `[runtime] licenses: ${attributionPackages.length} packages covered ${JSON.stringify(attributionCounts)}; ${vendoredLicenseKeys.length} external texts vendored`,
);

const finalStats = walk(out);
console.log(
  `[runtime] flat: ${(finalStats.bytes / 1024 / 1024).toFixed(1)} MB, ${finalStats.files} files, ${links.length} junctions (${externalCache.size} external packages); install with ensure-links.mjs`,
);
