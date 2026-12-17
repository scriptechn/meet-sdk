#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOPOLOGICAL_PACKAGES } from './build-packages.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

function resolveBunBin() {
  const candidates = [
    process.env.BUN_BIN,
    'bun',
    join(homedir(), '.bun', 'bin', 'bun'),
  ].filter(Boolean);

  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'pipe' });
    if (res.status === 0) return bin;
  }
  throw new Error('Could not find `bun` executable on PATH or ~/.bun/bin/bun');
}

function parseArgs(argv) {
  let publish = false;
  let skipBuild = false;
  let provenance = false;
  let tag = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--publish') {
      publish = true;
    } else if (arg === '--dry-run') {
      publish = false;
    } else if (arg === '--skip-build') {
      skipBuild = true;
    } else if (arg === '--provenance') {
      provenance = true;
    } else if (arg === '--tag') {
      tag = argv[++i] ?? null;
      if (!tag) throw new Error('--tag requires a value');
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { publish, skipBuild, provenance, tag };
}

function assertCleanPackedManifest(tarballPath, inspectRoot, dir) {
  const extractDir = join(inspectRoot, dir);
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir], { stdio: 'inherit' });
  const pkgJson = JSON.parse(readFileSync(join(extractDir, 'package', 'package.json'), 'utf8'));

  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkgJson[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [dep, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && (spec.startsWith('workspace:') || spec.startsWith('catalog:'))) {
        throw new Error(
          `Refusing to publish ${pkgJson.name}: leaked "${spec}" in ${field}.${dep}`,
        );
      }
    }
  }

  return pkgJson;
}

function main() {
  const { publish, skipBuild, provenance, tag } = parseArgs(process.argv.slice(2));
  const bunBin = resolveBunBin();

  if (!skipBuild) {
    console.log('[publish] Building all 12 packages in topological order...');
    execFileSync(process.execPath, [join(ROOT_DIR, 'scripts', 'build-packages.mjs')], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
    });
  }

  const workDir = mkdtempSync(join(tmpdir(), 'meet-sdk-publish-'));
  const tarballsDir = join(workDir, 'tarballs');
  const inspectDir = join(workDir, 'inspect');
  mkdirSync(tarballsDir, { recursive: true });
  mkdirSync(inspectDir, { recursive: true });

  try {
    console.log(
      `[publish] Mode: ${publish ? 'LIVE PUBLISH' : 'DRY RUN'} (${TOPOLOGICAL_PACKAGES.length} packages)`,
    );

    for (const dir of TOPOLOGICAL_PACKAGES) {
      const pkgDir = join(ROOT_DIR, 'packages', dir);
      const tarballPath = join(tarballsDir, `${dir}.tgz`);

      // Pack with Bun so `workspace:*` is rewritten to concrete semver versions in the tarball
      execFileSync(
        bunBin,
        ['pm', 'pack', '--filename', tarballPath, '--ignore-scripts', '--quiet'],
        { cwd: pkgDir, stdio: 'inherit' },
      );

      if (!existsSync(tarballPath)) {
        throw new Error(`Expected packed tarball at ${tarballPath}`);
      }

      const packedPkg = assertCleanPackedManifest(tarballPath, inspectDir, dir);
      const npmArgs = ['publish', tarballPath, '--access', 'public'];
      if (tag) npmArgs.push('--tag', tag);
      if (provenance && publish) npmArgs.push('--provenance');
      if (!publish) npmArgs.push('--dry-run');

      console.log(
        `[publish] ${publish ? 'Publishing' : 'Dry-run'} ${packedPkg.name}@${packedPkg.version} ...`,
      );
      execFileSync('npm', npmArgs, {
        cwd: ROOT_DIR,
        stdio: 'inherit',
      });
    }

    console.log(
      `[publish] ${publish ? 'Published' : 'Dry-run verified'} all ${TOPOLOGICAL_PACKAGES.length} packages in topological order.`,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
