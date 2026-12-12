// Preload bridge: the only surface the renderer gets.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pulsegate", {
  config: (): Promise<{ hasApiKey: boolean; apiUrl: string }> =>
    ipcRenderer.invoke("pulsegate:config"),
});
