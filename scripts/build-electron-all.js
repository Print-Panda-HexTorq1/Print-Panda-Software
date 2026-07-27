const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const releaseDir = path.join(projectRoot, 'release');
const buildRootDir = path.join(projectRoot, '.release-build');
const stashDir = path.join(projectRoot, '.release-stash');
const buildScript = path.join(__dirname, 'build-electron.js');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      PRINT_PANDA_MULTI_ARCH_CHILD: '1',
    },
    ...options,
  });

  if (!options.allowFailure && result.status !== 0) {
    process.exit(result.status || 1);
  }
  return result;
}

function clearDirectory(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function stashReleaseArtifacts(outputDir, arch) {
  fs.mkdirSync(stashDir, { recursive: true });
  const entries = fs.existsSync(outputDir) ? fs.readdirSync(outputDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes(`-${arch}.`)) {
      continue;
    }
    fs.copyFileSync(path.join(outputDir, entry.name), path.join(stashDir, entry.name));
  }
}

function restoreStashedArtifacts() {
  fs.mkdirSync(releaseDir, { recursive: true });
  const entries = fs.existsSync(stashDir) ? fs.readdirSync(stashDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    fs.copyFileSync(path.join(stashDir, entry.name), path.join(releaseDir, entry.name));
  }
}

function buildArchWithRetry(archFlag) {
  const arch = archFlag.replace(/^--/, '');
  const outputDir = path.join(buildRootDir, `${arch}-${Date.now()}`);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    clearDirectory(outputDir);
    const result = run(process.execPath, [buildScript, '--win', archFlag, `--config.directories.output=${outputDir}`], {
      allowFailure: true,
      env: {
        ...process.env,
        PRINT_PANDA_MULTI_ARCH_CHILD: '1',
        PRINT_PANDA_SKIP_PREBUILD_CLEAN: '1',
      },
    });
    if (result.status === 0) {
      return outputDir;
    }
    if (attempt === 2) {
      process.exit(result.status || 1);
    }
    console.warn(`${archFlag} build failed once; retrying in a fresh output folder.`);
  }
  return outputDir;
}

clearDirectory(stashDir);
clearDirectory(buildRootDir);

const x64OutputDir = buildArchWithRetry('--x64');
stashReleaseArtifacts(x64OutputDir, 'x64');

const ia32OutputDir = buildArchWithRetry('--ia32');
stashReleaseArtifacts(ia32OutputDir, 'ia32');

restoreStashedArtifacts();
clearDirectory(stashDir);
clearDirectory(buildRootDir);
