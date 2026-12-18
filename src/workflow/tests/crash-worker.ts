import { startWorkflow } from "../index.js";
import { demoTarget, offlineDemo } from "../offline.js";

// Only the forked test worker enters this handshake. The parent forcibly terminates it, with no cleanup.
if (!process.send) throw new Error("Expected the test parent's IPC channel.");
await startWorkflow(demoTarget, {
  ...offlineDemo(), root: process.argv[2],
  async onCheckpoint(stage, id) {
    if (stage !== "repair") return;
    await new Promise<void>(resolve => {
      process.once("message", () => resolve());
      process.send!({ id, stage });
    });
  }
}, "killed");
