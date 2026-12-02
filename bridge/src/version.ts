import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// Resolves from both src/ (tsx) and dist/ (built), which sit side by side.
const pkg = require("../package.json") as { version: string };

export const VERSION: string = pkg.version;
