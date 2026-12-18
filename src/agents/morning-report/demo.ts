import { createMorningReportGenerator } from "./index.js";
import { offlineCheckpoint } from "./tests/fixtures.js";

const checkpoint = await offlineCheckpoint();
const generate = createMorningReportGenerator({
  onReport({ dashboard, email }) {
    console.log("OFFLINE FIXTURES · Dashboard data");
    console.log(JSON.stringify(dashboard, null, 2));
    console.log("\nEmail subject:", email.subject);
    console.log("\nPlain text:\n", email.text);
    console.log("\nHTML:\n", email.html);
  }
});
await generate(checkpoint);
