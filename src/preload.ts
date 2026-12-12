import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pulsegate", {
  config: () => ipcRenderer.invoke("pulsegate:config"),
});
