import { createControl, createSite } from "./server.ts";
import { Store } from "./store.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. Copy .env.example to .env or run \`make setup\`.`);
    process.exit(1);
  }
  return value;
}

const store = new Store(required("TRAVEL_DATABASE_URL"));
const token = required("TRAVEL_CONTROL_TOKEN");
const sitePort = Number(process.env["TRAVEL_PORT"] ?? 4100);
const controlPort = Number(process.env["TRAVEL_CONTROL_PORT"] ?? 4101);

await store.migrate();
const site = createSite(store).listen(sitePort);
const control = createControl(store, token).listen(controlPort);
console.log(`travel demo on :${sitePort}, control API on :${controlPort}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    for (const server of [site, control]) {
      server.close();
      server.closeAllConnections();
    }
    void store.close();
  });
}
