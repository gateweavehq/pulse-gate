import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pulsegate", {
  config: () => ipcRenderer.invoke("pulsegate:config"),
  saveRecording: (session: string, name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke("pulsegate:save-recording", session, name, bytes),
});
