// These ten fixed cases are an acceptance sample, not a coverage denominator.
export const matrix = [
  ["poll-availability", "twelve-options-confirmed-hidden", "public/app.js"],
  ["task-link-only", "visibility-toggle-managed-visible-reply", "public/common.js"],
  ["poll-schedule-validation", "equal-times-rejected-then-created", "public/poll-options.js"],
  ["sale-quantity-boundary", "100-blocked-99-created", "public/sales.js"],
  ["sale-invalid-photo", "invalid-photo-rejected-then-created", "public/sales.js"],
  ["task-wanted-drafts", "task-published-wanted-draft-retained", "public/local-posts.js"],
  ["sale-pickup-draft", "request-restored-direct-created", "public/sales.js"],
  ["poll-cancel-unavailable", "cancel-no-vote-then-submit", "public/app.js"],
  ["task-deadline-rejection", "past-400-future-201", "src/store.js"],
  ["sale-photo-removal", "owner-removes-visitor-no-photo", "public/owner-edit.js"],
].map(([id, expected, source]) => ({ id, expected, source }));
