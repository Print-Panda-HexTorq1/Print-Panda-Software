const path = require('path');
const { spawnSync } = require('child_process');

const prebuildScript = path.resolve(__dirname, 'prebuild-electron.js');
const electronBuilderCli = require.resolve('electron-builder/out/cli/cli.js', {
  paths: [path.resolve(__dirname, '..')],
});

const incomingArgs = process.argv.slice(2);
const finalArgs = [...incomingArgs];

if (process.env.PRINT_PANDA_SKIP_PREBUILD_CLEAN !== '1') {
  const prebuild = spawnSync(process.execPath, [prebuildScript], {
    stdio: 'inherit',
    windowsHide: true,
  });

  if (prebuild.status !== 0) {
    const fallbackOutput = `release/fallback-${Date.now()}`;
    console.warn(`Prebuild cleanup failed. Using fallback output directory: ${fallbackOutput}`);
    finalArgs.push(`--config.directories.output=${fallbackOutput}`);
  }
}

const build = spawnSync(process.execPath, [electronBuilderCli, ...finalArgs], {
  stdio: 'inherit',
  windowsHide: true,
});

if (build.error) {
  console.error(build.error.message);
}

process.exit(build.status ?? 1);
