#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

/**
 * Exact topological dependency order across all 12 publishable packages:
 *   Tier 0: protocol, react-native-callkit
 *   Tier 1: storage-s3, media-worker, egress-recorder, egress-transcription, client-core, server
 *   Tier 2: react-core, nestjs
 *   Tier 3: web, react-native (depends on react-core + optional types from react-native-callkit)
 */
export const TOPOLOGICAL_PACKAGES = [
  'protocol',
  'storage-s3',
  'media-worker',
  'egress-recorder',
  'egress-transcription',
  'client-core',
  'server',
  'react-core',
  'react-native-callkit',
  'nestjs',
  'web',
  'react-native',
];

const POST_BUILD_HOOKS = {
  web(pkgDir) {
    copyFileSync(join(pkgDir, 'src', 'styles.css'), join(pkgDir, 'dist', 'styles.css'));
  },
  'media-worker'(pkgDir) {
    chmodSync(join(pkgDir, 'dist', 'cli.js'), 0o755);
  },
  'react-native'(pkgDir) {
    // Keep package root CommonJS so `app.plugin.js` loads via `require()`, while marking
    // compiled `dist/*.js` as ESM for zero-warning Node 26 + Metro consumption.
    writeFileSync(join(pkgDir, 'dist', 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`);
  },
  'react-native-callkit'(pkgDir) {
    writeFileSync(join(pkgDir, 'dist', 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`);
  },
};

function resolveTscBin() {
  const localTsc = join(
    ROOT_DIR,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
  );
  if (existsSync(localTsc)) {
    return localTsc;
  }
  return 'tsc';
}

function parseSelectedPackages(argv) {
  const arg = argv.find((item) => item.startsWith('--packages='));
  if (!arg) return TOPOLOGICAL_PACKAGES;
  const requested = new Set(
    arg
      .slice('--packages='.length)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const name of requested) {
    if (!TOPOLOGICAL_PACKAGES.includes(name)) {
      throw new Error(`Unknown package in --packages: "${name}"`);
    }
  }
  return TOPOLOGICAL_PACKAGES.filter((name) => requested.has(name));
}

function main() {
  const tscBin = resolveTscBin();
  const packagesToBuild = parseSelectedPackages(process.argv.slice(2));
  const startedAt = Date.now();

  for (const dir of packagesToBuild) {
    const pkgDir = join(ROOT_DIR, 'packages', dir);
    const distDir = join(pkgDir, 'dist');
    const tsconfigBuild = join(pkgDir, 'tsconfig.build.json');

    if (!existsSync(tsconfigBuild)) {
      throw new Error(`Missing tsconfig.build.json in packages/${dir}`);
    }

    rmSync(distDir, { recursive: true, force: true });
    process.stdout.write(`[build] packages/${dir} ...\n`);
    execFileSync(tscBin, ['-p', tsconfigBuild], {
      cwd: pkgDir,
      stdio: 'inherit',
    });

    POST_BUILD_HOOKS[dir]?.(pkgDir);
  }

  const elapsedMs = Date.now() - startedAt;
  process.stdout.write(
    `[build] Built ${packagesToBuild.length} package(s) in ${(elapsedMs / 1000).toFixed(2)}s.\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('build-packages.mjs')) {
  main();
}
