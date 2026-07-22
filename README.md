# Ele starter

This folder contains a blank Electron starter that follows the same runtime and build pattern as the working app in the project root.

## Included

- Electron 20.3.12 for older Windows compatibility
- Vite + React + JavaScript
- Tailwind CSS
- Framer Motion
- simple preload bridge for Electron renderer communication
- Windows build scripts for default, ia32, and all-arch packaging

## Run locally

```bash
cd ele
npm install
npm run dev
```

## Build installers

```bash
npm run build
npm run build:win:x32
npm run build:win:x64
npm run build:win7
npm run build:win:all
```

`build:win:x32` and `build:win7` both create the 32-bit Windows installer. `build:win:all` creates both x64 and x32 installers with the architecture in the filename.

## Structure

- `electron/main.js` for Electron bootstrap
- `electron/preload.js` for safe renderer bridge
- `scripts/` for packaging helpers
- `src/` for the sample one-page React UI
