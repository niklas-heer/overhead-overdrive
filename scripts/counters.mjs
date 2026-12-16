import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Keep the private receiver's name out of the public checkout. Require an
// explicit choice so a normal redeploy cannot silently remove the binding.
const service = process.env.COUNTER_SERVICE;
if (!service || !/^[a-z0-9-]+$/.test(service)) {
  throw new Error(
    "Set COUNTER_SERVICE to the counter Worker name, or off to disable counting.",
  );
}
const source = readFileSync("wrangler.jsonc", "utf8");
const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ""));
if (service !== "off") {
  config.services = [
    { binding: "COUNTERS", service, entrypoint: "OverdriveMetrics" },
  ];
}
config.main = "../" + config.main;
config.assets.directory = "../" + config.assets.directory;
mkdirSync(".wrangler", { recursive: true });
writeFileSync(".wrangler/production.json", JSON.stringify(config), {
  mode: 0o600,
});
