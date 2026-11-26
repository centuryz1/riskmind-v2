import { configureHttpDispatcher } from "@earendil-works/pi-coding-agent";

let initialized = false;

export function initializePiHttpTransport(): void {
  if (initialized) return;
  configureHttpDispatcher();
  initialized = true;
}
