import { detectGenericStage } from "./generic.js";

export const LEVER_ADAPTER = "lever";
export function detectLeverStage(snapshot) {
  return detectGenericStage(snapshot);
}
