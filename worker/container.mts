import { Container } from "@cloudflare/containers";

export { default, ApprovalLive, Approver } from "./staging.mjs";

export class LiveCheck extends Container<{ SMARTSPECTRA_API_KEY: string }> {
  defaultPort = 8080;
  sleepAfter = "10m";
  enableInternet = true;
  envVars = { SMARTSPECTRA_API_KEY: this.env.SMARTSPECTRA_API_KEY };
}
