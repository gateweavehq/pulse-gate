import { app, BrowserWindow, ipcMain } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareRealMeasurement, protectMeasurementPort } from "./measurement";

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
const key = process.env.SMARTSPECTRA_API_KEY || env.SMARTSPECTRA_API_KEY || "";
delete process.env.SMARTSPECTRA_API_KEY; // Do not pass an inherited credential to child processes.
const page = pathToFileURL(path.join(__dirname, "..", "index.html")).href;

function createWindow(): void {
  const win = new BrowserWindow({
    width: 520, height: 720, backgroundColor: "#0a0f0d",
    webPreferences: {
      preload: path.join(__dirname, "companion-preload.js"),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  const wc = win.webContents;
  const available = prepareRealMeasurement(key, () => {
    // Loading /main loads koffi and the actual platform library.
    const { bindSmartSpectraIpc } = require("@smartspectra/node-sdk/main");
    const protect = protectMeasurementPort(win, key, page);
    ipcMain.on("smartspectra:attach", protect);
    win.once("closed", () => ipcMain.removeListener("smartspectra:attach", protect));
    bindSmartSpectraIpc(win, { logger: () => {} });
  });
  wc.ipc.handle("pulsegate:config", () => ({
    realAvailable: available, hasApiKey: Boolean(key.trim()),
    apiUrl: process.env.PULSEGATE_API_URL || env.PULSEGATE_API_URL || "http://localhost:8787",
  }));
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
