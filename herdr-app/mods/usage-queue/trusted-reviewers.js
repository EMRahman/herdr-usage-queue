export const DEFAULT_TRUSTED_REVIEWERS = Object.freeze(["chatgpt-codex-connector[bot]"]);

/** The GitHub logins in force. A saved empty list keeps review feedback disabled. */
export function trustedReviewersOf(state) {
  const saved = state?.trustedReviewers;
  if (!Array.isArray(saved)) return DEFAULT_TRUSTED_REVIEWERS;
  const logins = saved.filter((login) => typeof login === "string").map((login) => login.trim().toLowerCase());
  return [...new Set(logins.filter(Boolean))];
}
