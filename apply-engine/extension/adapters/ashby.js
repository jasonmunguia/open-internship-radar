import { detectGenericStage } from "./generic.js";

export const ASHBY_ADAPTER = "ashby";
export function detectAshbyStage(snapshot) {
  return detectGenericStage(snapshot);
}
