import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Controller } from "./controller";
import { recordStream } from "./recording";

const controller = new Controller({ mock: new MockSignal(), real: window.createRealSignal, record: recordStream });

window.addEventListener("pagehide", controller.close);
async function render() {
  const config = await window.pulsegate?.config().catch(() => undefined);
  if (config) controller.configure(config);
  createRoot(document.getElementById("root")!).render(<App controller={controller} staging={config?.staging} />);
}
void render();
