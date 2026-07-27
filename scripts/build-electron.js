const path = require('path');
const { spawnSync } = require('child_process');

const prebuildScript = path.resolve(__dirname, 'prebuild-electron.js');
const electronBuilderCli = require.resolve('electron-builder/out/cli/cli.js', {
  paths: [path.resolve(__dirname, '..')],
});

const incomingArgs = process.argv.slice(2);
const finalArgs = [...incomingArgs];
const knownArchFlags = new Set(['--x64', '--ia32', '--arm64']);
const requestedArchFlags = finalArgs.filter((arg) => knownArchFlags.has(arg));
const uniqueArchFlags = [...new Set(requestedArchFlags)];

if (uniqueArchFlags.length > 1 && process.env.PRINT_PANDA_MULTI_ARCH_CHILD !== '1') {
  const allArchScript = path.resolve(__dirname, 'build-electron-all.js');
  const allArchBuild = spawnSync(process.execPath, [allArchScript], {
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exit(allArchBuild.status ?? 1);
}

if (process.env.PRINT_PANDA_SKIP_PREBUILD_CLEAN !== '1') {
  const prebuild = spawnSync(process.execPath, [prebuildScript], {
    stdio: 'inherit',
    windowsHide: true,
  });

  if (prebuild.status !== 0) {
    const fallbackOutput = `.electron-release-fallback/fallback-${Date.now()}`;
    console.warn(`Prebuild cleanup failed. Using fallback output directory: ${fallbackOutput}`);
    finalArgs.push(`--config.directories.output=${fallbackOutput}`);
  }
}

const commonArgs = finalArgs.filter((arg) => !knownArchFlags.has(arg));

function runBuild(args) {
  return spawnSync(process.execPath, [electronBuilderCli, ...args], {
    stdio: 'inherit',
    windowsHide: true,
  });
}

let build;
if (uniqueArchFlags.length > 1) {
  for (const archFlag of uniqueArchFlags) {
    build = runBuild([...commonArgs, archFlag]);
    if (build.error) {
      console.error(build.error.message);
    }
    if ((build.status ?? 1) !== 0) {
      process.exit(build.status ?? 1);
    }
  }
} else {
  build = runBuild(finalArgs);
}

if (build.error) {
  console.error(build.error.message);
}

process.exit(build.status ?? 1);
