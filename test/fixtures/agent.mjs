// Run the installed router with fake DO stubs. Only the workerd Agent base is replaced.
export { getAgentByName, routeAgentRequest } from "agents/routing";

export class Agent {
  setState(next) {
    this.validateStateChange(next, "server");
    this.state = next;
  }

  schedule(at, method) {
    this.alarm = { at, method };
  }
}
