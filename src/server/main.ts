import { pathToFileURL } from "node:url";
import { reportingConfig } from "./config.js";
import { createReportingServer } from "./server.js";

function main() {
  const config = reportingConfig();
  const server = createReportingServer(config);
  server.on("error", () => {
    console.error("Reporting server could not listen. Check the loopback address and port.");
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    console.log(`Reporting API listening at http://localhost:${config.port}/api`);
    const shutdown = () => server.close();
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main();
  } catch {
    console.error("Invalid reporting configuration. Use a loopback address and a port from 1 to 65535.");
    process.exitCode = 1;
  }
}
