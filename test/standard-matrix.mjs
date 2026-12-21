// These ten fixed cases are an acceptance sample, not a coverage denominator.
export const matrix = [
  ["poll-availability", "201-confirmed-hidden", "README.md#polls"],
  ["task-link-only", "managed-visible-reply", "README.md#tasks-and-replies"],
  ["task-discovery-twins", "public-only-noindex", "test/discovery.test.js:43"],
  ["sale-two-managers", "403-200-200-409-stock-2", "test/app.test.js:195"],
  ["pickup-window-reapply", "pending-none-pending", "test/app.test.js:1141"],
  ["poll-organizer-expiry", "private-to-public-1-0", "test/app.test.js:712"],
  ["sale-ui-claimed", "201-claimed", "README.md#free-giveaways"],
  ["wanted-reply", "201-public-message-private-contact", "README.md#wanted-posts"],
  ["found-private-claim", "201-private-proof", "README.md#found-items"],
  ["secrex-destroy", "unlock-destroy", "README.md#secrex"],
].map(([id, expected, source]) => ({ id, expected, source }));
