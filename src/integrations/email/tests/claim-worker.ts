import { claim } from "../records.js";

// Exercise a real process boundary, leaving one receipt and one interrupted claim.
const [, , root, runId] = process.argv;
if (!root || !runId) throw new Error("Expected test directory and run ID.");
const sent = await claim(root, "digest", runId);
await sent!.save({ status: "accepted", attempts: 1 });
const pending = await claim(root, "digest", "interrupted");
await pending!.save({ status: "in_progress", attempts: 1 });
