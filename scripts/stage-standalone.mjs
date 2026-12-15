import { cpSync } from "node:fs";

// Next's standalone output omits assets normally served by a CDN.
for (const directory of [".next/static", "public"]) {
  cpSync(directory, `.next/standalone/${directory}`, { recursive: true });
}
