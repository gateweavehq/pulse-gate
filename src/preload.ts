import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pulsegate", {
  pending: () => ipcRenderer.invoke("pulsegate:pending"),
  status: (id: string) => ipcRenderer.invoke("pulsegate:status", id),
  openApproval: (id: string) => ipcRenderer.invoke("pulsegate:openApproval", id),
  config: () => ipcRenderer.invoke("pulsegate:config"),
  saveRecording: (session: string, name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke("pulsegate:save-recording", session, name, bytes),
});
