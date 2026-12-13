import { recommendationFixture } from "./fixture.js";
import { syntheticReport } from "./report.js";

if (process.argv.length !== 2)
  throw new Error(
    "The Phase 0A runner accepts no arguments and uses the built-in synthetic fixture."
  );

console.log(JSON.stringify(syntheticReport(recommendationFixture()), null, 2));
