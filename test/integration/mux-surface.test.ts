import { it } from "node:test";
import { getAvailableBackends } from "./harness.ts";

// The old surface tests could act on ambient panes and accept typed input as
// output. They are removed; the future owned-context adapter must supply fresh,
// execution-generated sentinel and own-window focus/layout checks.
getAvailableBackends();
it.skip("surface integration requires owned-context/private-CLI preflight adapter", () => {});
