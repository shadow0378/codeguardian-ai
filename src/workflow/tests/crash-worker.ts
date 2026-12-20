import { startWorkflow } from "../index.js";
import { demoTarget, offlineDemo } from "../offline.js";

// Only the forked test worker enters this handshake. The parent forcibly terminates it, with no cleanup.
if (!process.send) throw new Error("Expected the test parent's IPC channel.");
const [root, objects] = process.argv.slice(2);
const fixture = objects ? await import("./revision-fixture.js") : undefined;
const options = fixture ? fixture.revisionOptions(root, objects).options : { ...offlineDemo(), root };
await startWorkflow(fixture?.target ?? demoTarget, {
  ...options,
  async onCheckpoint(stage, id) {
    if (stage !== "repair") return;
    await new Promise<void>(resolve => {
      process.once("message", () => resolve());
      process.send!({ id, stage });
    });
  }
}, fixture?.runId ?? "killed");
