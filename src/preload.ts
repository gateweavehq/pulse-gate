import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pulsegate", {
  pending: () => ipcRenderer.invoke("pulsegate:pending"),
  status: (id: string) => ipcRenderer.invoke("pulsegate:status", id),
  watchStatus: (id: string, update: (status: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, proposalId: string, status: string) => {
      if (id === proposalId) update(status);
    };
    ipcRenderer.on("pulsegate:status", listener);
    void ipcRenderer.invoke("pulsegate:watch", id);
    return () => {
      ipcRenderer.removeListener("pulsegate:status", listener);
      void ipcRenderer.invoke("pulsegate:watch", null);
    };
  },
  startPresence: (id: string, turnsOnly?: boolean) => ipcRenderer.invoke("pulsegate:startPresence", id, turnsOnly),
  finishPresence: (input: unknown) => ipcRenderer.invoke("pulsegate:finishPresence", input),
  openApproval: (id: string) => ipcRenderer.invoke("pulsegate:openApproval", id),
  config: () => ipcRenderer.invoke("pulsegate:config"),
  saveRecording: (session: string, name: string, bytes: Uint8Array) =>
    ipcRenderer.invoke("pulsegate:save-recording", session, name, bytes),
});
