import { app, BrowserWindow, Menu, Notification, ipcMain, shell } from "electron";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createVideoWriter } from "./videoWriter";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareRealMeasurement, protectMeasurementPort } from "./measurement";

import { stagingClient, stagingOrigin } from "./staging";
import { presenceHandoff } from "./presenceHandoff";

function loadEnv(): Record<string, string> {
  try {
    const lines = readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/);
    return Object.fromEntries(lines.flatMap(line => {
      const match = line.match(/^([A-Z_]+)=(.*)$/);
      return match ? [[match[1], match[2].trim()]] : [];
    }));
  } catch {
    return {};
  }
}

const env = loadEnv();
const origin = stagingOrigin(process.env.PULSEGATE_STAGING_URL || env.PULSEGATE_STAGING_URL);
const agentKey = process.env.PULSEGATE_AGENT_KEY || env.PULSEGATE_AGENT_KEY;
delete process.env.PULSEGATE_AGENT_KEY;
const key = process.env.SMARTSPECTRA_API_KEY || env.SMARTSPECTRA_API_KEY || "";
delete process.env.SMARTSPECTRA_API_KEY; // Do not pass an inherited credential to child processes.
// Debug recording is opt-in and local only: PULSEGATE_RECORD=1.
const record = (process.env.PULSEGATE_RECORD || env.PULSEGATE_RECORD) === "1";
const recordRoot = path.join(os.homedir(), ".gateweave-scratch", "pulsegate-recordings");
const page = pathToFileURL(path.join(__dirname, "..", "index.html")).href;

// Windows groups the taskbar button and takes its icon by this id.
app.setName?.("PulseGate");
if (process.platform === "win32") app.setAppUserModelId?.("com.gateweave.pulsegate");
const icon = path.join(__dirname, "..", "assets", process.platform === "win32" ? "icon.ico" : "icon.png");

function createWindow(): void {
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({
    title: "PulseGate", icon,
    width: 560, height: 980, minWidth: 480, minHeight: 720, resizable: true, backgroundColor: "#f7f5f1",
    ...(process.platform === "win32" ? {
      titleBarStyle: "hidden" as const,
      titleBarOverlay: { color: "#f7f5f1", symbolColor: "#1d1b18", height: 40 },
    } : process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    webPreferences: {
      devTools: false, preload: path.join(__dirname, "companion-preload.js"),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  const wc = win.webContents;
  wc.on("before-input-event", (event, input) => {
    const command = process.platform === "darwin" ? input.meta : input.control;
    if (input.type !== "keyDown" || !command || input.alt || input.shift) return;
    if (input.key.toLowerCase() === "w") {
      event.preventDefault();
      win.close();
    } else if (process.platform === "darwin" && input.key.toLowerCase() === "q") {
      event.preventDefault();
      app.quit();
    }
  });
  const available = prepareRealMeasurement(key, () => {
    // Loading /main loads koffi and the actual platform library.
    const { bindSmartSpectraIpc } = require("@smartspectra/node-sdk/main");
    const protect = protectMeasurementPort(win, key, page);
    ipcMain.on("smartspectra:attach", protect);
    win.once("closed", () => ipcMain.removeListener("smartspectra:attach", protect));
    bindSmartSpectraIpc(win, { logger: () => {} });
  });
  const debug = (process.env.PULSEGATE_DEBUG || env.PULSEGATE_DEBUG) === "1";
  wc.ipc.handle("pulsegate:config", () => ({
    debug, allowVirtualCamera: debug && (process.env.PULSEGATE_ALLOW_VIRTUAL_CAMERA || env.PULSEGATE_ALLOW_VIRTUAL_CAMERA) === "1",
    realAvailable: available, hasApiKey: Boolean(key.trim()),
    apiUrl: process.env.PULSEGATE_API_URL || env.PULSEGATE_API_URL || "http://localhost:8787",
    record, staging: Boolean(origin && agentKey),
  }));
  if (origin && agentKey) {
    const client = stagingClient(origin, agentKey, url => shell.openExternal(url),
      (id, status) => wc.send("pulsegate:status", id, status),
      presenceHandoff(win, init => Notification.isSupported()
        ? new Notification(init)
        : { show() {} }, process.platform));
    for (const method of ["pending", "status", "watch", "startPresence", "finishPresence", "openApproval"] as const) {
      wc.ipc.handle("pulsegate:" + method, (event, id: unknown, turnsOnly: unknown) => {
        if (event.senderFrame !== wc.mainFrame || event.senderFrame?.url !== page) throw new Error("Invalid caller");
        return method === "startPresence" ? client.startPresence(id, turnsOnly) : client[method](id);
      });
    }
    win.once("closed", client.stop);
  }
  const writeVideo = createVideoWriter();
  wc.ipc.handle("pulsegate:save-recording", (event, session: unknown, name: unknown, bytes: unknown) => {
    if (!record || event.senderFrame !== wc.mainFrame || event.senderFrame?.url !== page) return;
    if (typeof session !== "string" || !/^[0-9t-]{10,40}z?$/.test(session)) return;
    if (typeof name !== "string" || !/^[a-z0-9-]{1,60}\.(webm|jpg|json)$/.test(name)) return;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 200 * 1024 * 1024) return;
    mkdirSync(path.join(recordRoot, session), { recursive: true });
    // Resolve links so a pre-existing junction or symlink cannot move the write elsewhere,
    // and never overwrite: "wx" fails if the file (or a link with its name) exists.
    const root = realpathSync(recordRoot);
    const dir = realpathSync(path.join(recordRoot, session));
    if (path.dirname(dir) !== root) return;
    const file = path.join(dir, name);
    try {
      if (name === "video.webm") {
        writeVideo(dir, bytes);
      } else {
        writeFileSync(file, bytes, { flag: "wx" });
      }
    } catch {
      // Existing file: keep the first write.
    }
  });
  wc.on("will-frame-navigate", event => event.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    available && contents === wc && permission === "media" && details.mediaType === "video"
      && details.requestingUrl === page);
  wc.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(available && contents === wc && permission === "media" && details.isMainFrame
      && details.requestingUrl === page && types?.length === 1 && types[0] === "video");
  });
  void win.loadURL(page);
}
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
