#!/usr/bin/env node
// CLI entry: `opencode-muse-plugin [install|serve] [options]`
// Bare invocation runs the installer.
import { main } from "../src/installer.js";

process.exitCode = await main();
