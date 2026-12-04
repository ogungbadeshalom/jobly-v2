import { app, BrowserWindow, dialog } from "electron";
import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import http from "http";
import fs from "fs";
import crypto from "crypto";

// Jobly v2 Electron shell — wraps the faster-chat-derived server (compiled
// Bun binary) + Preact frontend. Ports every v1 lesson:
//   identity-checked boot wait, single-instance lock, boot log, crash dialog
//   (never silent quits), version-gated auto-update, dedicated port 3487.

let autoUpdater = null;
try {
  const { autoUpdater: au } = await import("electron-updater");
  autoUpdater = au;
} catch {
  /* dev without electron-updater — fine */
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

// Dev and packaged builds MUST NOT share a port (v1 lesson: waitForServer
// accepted the dev server's 200 and showed the wrong data). Packaged = 3487.
const SERVER_PORT = process.env.JOBLY_PORT || (isDev ? 3001 : 3487);
const APP_URL = `http://127.0.0.1:${SERVER_PORT}`;

if (!isDev && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

let envExtra = null;
const logLine = (text) => {
  const line = `[${new Date().toISOString()}] ${text}`;
  console.log(line);
  if (!isDev && bootLog) {
    try {
      fs.appendFileSync(bootLog, line + "\n");
    } catch {}
  }
};

let bootLog = null;
let mainWindow = null;
let serverProc = null;
let quitting = false;

// Identity-checked boot wait: the route only exists on OUR server, so a
// foreign process squatting the port can never pass as "booted" (v1 bug).
function waitForServer(url, timeoutMs = 300000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const ping = () => {
      // Identity check: /api/jobly/health is public, jobly-specific, and
      // only exists on OUR server. Verify the flag, not just a 200.
      http
        .get(`${url}/api/jobly/health`, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => {
            try {
              if (res.statusCode < 500 && JSON.parse(body).ok === true) return resolve();
            } catch {}
            retry();
          });
        })
        .on("error", retry);
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`Jobly server did not boot within ${timeoutMs / 1000}s`));
      }
      setTimeout(ping, 1500);
    };
    ping();
  });
}

function startServer() {
  const serverDir = isDev
    ? path.join(__dirname, "..", "server")
    : path.join(process.resourcesPath, "server");

  if (!isDev) {
    bootLog = path.join(app.getPath("userData"), "jobly-boot.log");
    try {
      fs.appendFileSync(bootLog, `=== Jobly boot ${new Date().toISOString()} ===\n`);
    } catch {}
    logLine(`userData: ${app.getPath("userData")}`);
  }

  // The server ships as source + production node_modules + a bundled Bun
  // runtime binary (server/bun/). Spawn the binary against src/index.js —
  // identical code path to dev, no cross-compilation risk for v0.2.0.
  const exeName = process.platform === "win32" ? "bun.exe" : "bun";
  const serverBun = path.join(serverDir, "bun", exeName);
  const serverEntry = "src/index.js";

  const dataDir = path.join(app.getPath("userData"), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "jobly-runs"), { recursive: true });

  const spawnArgs = [serverEntry];
  const spawnCmd = isDev ? "bun" : serverBun;
  envExtra = {
    JOBLY_NODE_BIN: isDev ? "bun" : serverBun,
    FRONTEND_DIST: "frontend-dist",
  };

  serverProc = spawn(spawnCmd, spawnArgs, {
    cwd: serverDir,
    env: {
      ...process.env,
      ...envExtra,
      PORT: String(SERVER_PORT),
      NODE_ENV: isDev ? "development" : "production",
      DATABASE_URL: `sqlite://${path.join(dataDir, "chat.db").replace(/\\/g, "/")}`,
      // AI fallbacks (the UI-configured provider still wins server-side)
      JOBLY_AI_MODEL: "glm-5.3-flash",
      JOBLY_AI_BASE_URL: "https://freeinference.org/v1",
      DISPLAY: process.env.DISPLAY || ":0",
    },
    stdio: isDev ? "inherit" : ["ignore", "pipe", "pipe"],
  });

  if (!isDev) {
    serverProc.stdout.on("data", (d) => logLine(`[server] ${String(d).trimEnd()}`));
    serverProc.stderr.on("data", (d) => logLine(`[server-err] ${String(d).trimEnd()}`));
  }

  serverProc.on("exit", (code) => {
    if (!quitting && mainWindow && !mainWindow.isDestroyed()) {
      logLine(`server exited with code ${code}`);
      // Never quit silently (v1 lesson)
      if (!isDev) {
        const hint =
          code !== 0
            ? `The built-in server exited with code ${code}.\n\nDiagnosis log:\n${bootLog}\n\nLast lines show the error (EADDRINUSE = port ${SERVER_PORT} in use by another program).`
            : `The built-in server stopped (code 0). Boot log:\n${bootLog}`;
        try {
          dialog.showErrorBox("Jobly server stopped", hint);
        } catch {}
      }
      app.quit();
    }
  });
}

// Local auth auto-provision: the desktop is single-user — create/refresh a
// local admin and hand its session cookie to the window. Consumer never
// sees a login page. Local-only (127.0.0.1), credentials never leave the box.
function credsFile() {
  return path.join(app.getPath("userData"), "jobly-auth.json");
}

async function ensureLocalAuth(baseUrl) {
  const credPath = credsFile();
  let creds = null;
  try {
    creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
  } catch {
    creds = {
      username: "jobly",
      password: crypto.randomBytes(24).toString("base64url"),
    };
    fs.writeFileSync(credPath, JSON.stringify(creds, null, 2));
  }

  const tryLogin = async () => {
    // The session id rides ONLY in the Set-Cookie header — the JSON body has
    // just {user, session:{expiresAt}} (v2 bug found in local debug: reading
    // sess.id from the body always failed → login page for every consumer).
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(creds),
    });
    if (!res.ok) return null;
    const cookies = res.headers.getSetCookie?.() || [res.headers.get("set-cookie") || ""];
    const sc = cookies.find((c) => c.startsWith("session="));
    if (!sc) return null;
    const value = sc.split(";")[0].slice("session=".length);
    const expMatch = sc.match(/Expires=([^;]+)/i);
    return { value, expires: expMatch ? new Date(expMatch[1]) : null };
  };

  let cookie = await tryLogin();
  if (!cookie) {
    // Register (works only for the first user — exactly what we want)
    await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(creds),
    }).catch(() => {});
    cookie = await tryLogin();
  }

  if (cookie?.value) {
    await mainWindow.webContents.session.cookies.set({
      url: baseUrl,
      name: "session",
      value: cookie.value,
      ...(cookie.expires ? { expirationDate: cookie.expires.getTime() / 1000 } : {}),
      httpOnly: true,
      sameSite: "lax",
    });
    logLine("local auth ready (auto-login)");
    return true;
  }
  logLine("local auth: login/register failed — login page will show");
  return false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "Jobly",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadURL(isDev ? APP_URL : `${APP_URL}/jobs`);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  try {
    startServer();
    await waitForServer(APP_URL);
  } catch (err) {
    dialog.showErrorBox("Jobly failed to start", String(err.message || err));
    app.quit();
    return;
  }
  if (!isDev) {
    mainWindow = new BrowserWindow({ show: false, webPreferences: {} }); // cookie carrier
    await ensureLocalAuth(APP_URL);
    mainWindow.destroy();
    mainWindow = null;
  }
  createWindow();

  // Auto-update: silent check 8s after launch, download in background,
  // native "Install & restart" dialog on ready (works from ANY screen).
  if (!isDev && autoUpdater) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("error", (e) => logLine(`updater: ${e?.message || e}`));
    autoUpdater.on("update-downloaded", () => {
      dialog.showMessageBox({
        type: "info",
        title: "Jobly update ready",
        message: "A new Jobly version was downloaded. Install now?",
        buttons: ["Install & restart", "Later"],
        defaultId: 0,
      }).then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      }).catch(() => {});
    });
    setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 8000);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  quitting = true;
  if (serverProc) serverProc.kill();
  app.quit();
});

process.on("exit", () => {
  if (serverProc) serverProc.kill();
});
