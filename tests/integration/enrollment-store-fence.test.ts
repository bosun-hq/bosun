import { expect, test } from "bun:test";
import { enrollmentStoreFence } from "../../apps/client/src/enrollment/store-fence";

test("a closed enrollment drains admitted bridge work and refuses stale callbacks", async () => {
  const fence = enrollmentStoreFence();
  const writer = Promise.withResolvers<void>();
  const state: string[] = [];
  const { write } = fence.guard({
    async write(value: string) {
      await writer.promise;
      state.push(value);
    },
  });

  const admitted = write("admitted");
  let drained = false;
  const drain = fence.drain().then(() => { drained = true; });
  await expect(write("stale")).rejects.toThrow("Enrollment is closed");
  expect(drained).toBe(false);
  writer.resolve();
  await admitted;
  await drain;
  expect(state).toEqual(["admitted"]);
  await expect(write("after purge")).rejects.toThrow("Enrollment is closed");
});
