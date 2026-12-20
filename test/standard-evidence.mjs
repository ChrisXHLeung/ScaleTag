// Only explicitly reviewed synthetic IDs may be sent to the AI assistant.
export const CASE_IDS = Object.freeze(["poll-availability", "task-link-only"]);
const OBSERVED = new Set(["pass", "fail", "not_run"]);

export function sanitizeEvidence(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== CASE_IDS.length ||
      !CASE_IDS.every(id => Object.hasOwn(value, id) && OBSERVED.has(value[id]))) {
    throw new Error("Invalid standardized case evidence");
  }
  // Reconstruct instead of forwarding the input object or any extra data.
  return CASE_IDS.map(id => ({ case: id, expected: "pass", observed: value[id] }));
}

export function createRecorder() {
  const observations = Object.fromEntries(CASE_IDS.map(id => [id, "not_run"]));
  return {
    async runCase(id, fn) {
      if (!Object.hasOwn(observations, id)) throw new Error("Case is not allowlisted");
      try {
        await fn();
        observations[id] = "pass";
      } catch (error) {
        observations[id] = "fail";
        throw error;
      }
    },
    snapshot() {
      return { ...observations };
    },
  };
}
