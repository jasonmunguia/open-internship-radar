import { detectGenericStage } from "./generic.js";

export const SMARTRECRUITERS_ADAPTER = "smartrecruiters";
export function detectSmartRecruitersStage(snapshot) {
  return detectGenericStage(snapshot);
}
