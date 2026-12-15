import { SESSION_MS } from "./session";
import type { BrowserWindow, IpcMainEvent } from "electron";

export function prepareRealMeasurement(key: string, bind: () => void): boolean {
  if (!key.trim()) return false;
  try {
    bind();
    return true;
  } catch {
    return false;
  }
}

// SDK 3.5.0 sends configure over the port before start. Register first on
// the same IPC emitter so this listener sees the main-side clone
// before the stock bindSmartSpectraIpc listener consumes it.
export function protectMeasurementPort(win: BrowserWindow, key: string, page: string) {
  return (event: IpcMainEvent) => {
    if (event.sender !== win.webContents) return;
    const port = event.ports[0];
    if (!port) return;
    if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== page) {
      port.close();
      return;
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const clear = () => clearTimeout(deadline);
    port.on("message", ({ data }) => {
      if (data?.kind === "configure") {
        data.options = { ...data.options, apiKey: key, enableTelemetry: false };
      } else if (data?.kind === "start" && !deadline) {
        // Backstop if renderer timers or the renderer itself become unresponsive.
        deadline = setTimeout(() => win.destroy(), SESSION_MS);
      } else if (data?.kind === "destroy") {
        clear();
      }
    });
    port.once("close", clear);
    win.once("closed", clear);
    port.once("close", () => win.removeListener("closed", clear));
  };
}
