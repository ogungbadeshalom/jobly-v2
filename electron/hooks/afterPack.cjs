// electron-builder afterPack hook.
//
// WHY THIS EXISTS: electron-builder excludes *.exe files when the build runs
// on a non-Windows host ( getNodeModuleExcludedExts, issue #1738 ) — and that
// exclusion also strips .exe files from extraResources. Our server needs the
// WINDOWS bun runtime (server/bun/bun.exe) inside the package, so a Linux
// CI build silently shipped the LINUX bun binary instead — and the packaged
// app died with spawn ENOENT on Windows (v0.2.0, 2026-12-04).
//
// This hook copies the Windows bun binary into the packed resources AFTER
// the exclusion pass, for the Windows target only.
const fs = require("fs");
const path = require("path");

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "win32") return;
  const projectDir = context.packager.projectDir || context.packager.appInfo.projectDir;
  const src = path.join(projectDir, "..", "server", "bun", "bun-win.exe");
  const destDir = path.join(context.appOutDir, "resources", "server", "bun");
  const dest = path.join(destDir, "bun.exe");
  if (!fs.existsSync(src)) {
    throw new Error(`afterPack: Windows bun runtime missing at ${src} — CI must download it before packaging`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`✓ afterPack: bundled Windows bun runtime (${(fs.statSync(dest).size / 1048576).toFixed(1)}MB)`);
};
