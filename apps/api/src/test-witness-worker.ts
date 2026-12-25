// One of two processes that share a witness file. Input: database URL, witness path and the rotations to commit.
import { RotationPersistence } from "./recovery-checkpoints.ts";
import { testPostgresStore } from "./test-postgres.ts";

const [url, path, input] = Bun.argv.slice(2) as [string, string, string];
const jobs = await Bun.file(input).json() as { entry: { account: string; generation: number; seq: number; prev: string }; hash: string; envelope: string }[];
const store = await testPostgresStore(url);
const persistence = new RotationPersistence(store, path, true);
await persistence.verify();
let done = false;
let checks = 0;
const checking = (async () => {
  // What a replica does that starts while the others rotate.
  while (!done) {
    const starting = new RotationPersistence(store, path, true);
    await starting.verify();
    starting.close();
    checks++;
  }
})();
const results = [];
for (const { entry, hash, envelope } of jobs) results.push(await persistence.commit(entry, Buffer.from(hash, "base64url"), envelope, 3));
done = true;
await checking;
persistence.close();
await store.close();
console.log(JSON.stringify({ results, checks }));
