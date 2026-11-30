import { it } from "node:test";
import { getAvailableBackends } from "./harness.ts";

// Live execution requires the separately reviewed owned-context adapter. Static
// config and the offline scenario assertions are not live lifecycle evidence.
getAvailableBackends();
it.skip("lifecycle integration requires owned-context/private-CLI preflight adapter", () => {});
