import { detectGenericStage } from "./generic.js";

export const GREENHOUSE_ADAPTER = "greenhouse";
export function detectGreenhouseStage(snapshot) {
  return detectGenericStage(snapshot);
}
