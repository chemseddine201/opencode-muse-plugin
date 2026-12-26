#!/usr/bin/env node
// CLI entry: `opencode-chemseddine201 [install|serve] [options]`
// Bare invocation runs the installer.
import { main } from "../src/installer.js";

process.exitCode = await main();
