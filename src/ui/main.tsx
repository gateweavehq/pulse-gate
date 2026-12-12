import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Controller } from "./controller";
import { recordStream } from "./recording";

const controller = new Controller({ mock: new MockSignal(), real: window.createRealSignal, record: recordStream });
void window.pulsegate?.config().then(config => controller.configure(config)).catch(() => {});
window.addEventListener("pagehide", controller.close);
createRoot(document.getElementById("root")!).render(<App controller={controller} />);
