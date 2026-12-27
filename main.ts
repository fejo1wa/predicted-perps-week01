// Breakwater Perps Momentum — sandbox entrypoint (Node 22).
//
// The make.fun sandbox runs this file offline, twice, and scores only
// /output/PREDICTED.json. So this program does exactly one thing: copy the
// signed bind receipt that ships in this repo to the output directory.
// No network, no secrets, no environment reads beyond nothing at all.
//
// In the sandbox the repo lives at /bot and the output at /output. When run
// locally for a smoke test those paths usually do not exist, so we fall back
// to paths relative to this file (./PREDICTED.json -> ./output/PREDICTED.json).

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function pickSource(): string {
  const sandboxPath = "/bot/PREDICTED.json";
  if (existsSync(sandboxPath)) return sandboxPath;
  return join(here, "PREDICTED.json");
}

function pickDestination(): string {
  if (existsSync("/output") || existsSync("/bot")) {
    return "/output/PREDICTED.json";
  }
  return join(here, "output", "PREDICTED.json");
}

const source = pickSource();
const destination = pickDestination();

mkdirSync(dirname(destination), { recursive: true });
copyFileSync(source, destination);

console.log(`copied ${source} -> ${destination}`);
