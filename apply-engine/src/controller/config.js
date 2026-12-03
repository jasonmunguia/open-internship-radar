import { APPLICANT } from "./applicant.js";

export const APPLICATION_POLICY_PATH = process.env.APPLICATION_POLICY_PATH ?? APPLICANT.paths.answerPolicy;

export function credentialConfig(environment = process.env) {
  return Object.freeze({
    stemService: environment.APPLICATION_PASSWORD_STEM_SERVICE ?? "internship-apply-password-stem",
    stemAccount: environment.APPLICATION_PASSWORD_STEM_ACCOUNT ?? "default",
    siteService: "workday-autofill"
  });
}
