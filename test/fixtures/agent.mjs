// Run the installed router with fake DO stubs. Only the workerd Agent base is replaced.
export { getAgentByName, routeAgentRequest } from "agents/routing";

export class Agent {
  setState(next) {
    this.validateStateChange(next, "server");
    this.state = next;
    this.broadcast(JSON.stringify({ type: "cf_agent_state", state: next }));
  }

  getConnections() { return []; }

  broadcast(message) {
    for (const socket of this.getConnections()) socket.send(message);
  }

  schedule(at, method) {
    this.alarm = { at, method };
  }
}
