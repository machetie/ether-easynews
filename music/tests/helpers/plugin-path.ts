import { fileURLToPath } from "node:url";

// The music plugin under test.
export const PLUGIN_PATH: string = fileURLToPath(new URL("../../src/plugin.ts", import.meta.url));
