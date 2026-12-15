import { createRoot } from "react-dom/client";
import { App } from "./App";
import { MockSignal } from "../mockSignal";
import { Controller, request } from "./controller";
import { recordStream } from "./recording";

const controller = new Controller({ presence: window.pulsegate, mock: new MockSignal(), real: window.createRealSignal, record: recordStream });

window.addEventListener("pagehide", controller.close);
async function render() {
  const config = await window.pulsegate?.config().catch(() => undefined);
  if (config) controller.configure(config);
  if (!config?.staging) controller.review(request.approval, true);
  createRoot(document.getElementById("root")!).render(<App controller={controller} staging={config?.staging} />);
}
void render();
