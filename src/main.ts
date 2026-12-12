// Electron main process. API key lives here only; renderer never sees it.
// Electron types are not a dependency of the skeleton build, so require loosely.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app, BrowserWindow, ipcMain } = require("electron");
import * as path from "path";
import * as fs from "fs";

function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const file = path.join(__dirname, "..", ".env");
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
  }
  return env;
}

const env = loadEnv();
const apiKey = process.env.SMARTSPECTRA_API_KEY || env.SMARTSPECTRA_API_KEY || "";

function createWindow(): void {
  const win = new BrowserWindow({
    width: 520,
    height: 720,
    backgroundColor: "#0a0f0d",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  void win.loadFile(path.join(__dirname, "..", "index.html"));
}

ipcMain.handle("pulsegate:config", () => ({
  // Never send the key itself to the renderer.
  hasApiKey: Boolean(apiKey),
  apiUrl: process.env.PULSEGATE_API_URL || env.PULSEGATE_API_URL || "http://localhost:8787",
}));

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
