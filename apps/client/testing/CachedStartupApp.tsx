// The cached entry's startup without the native store: an open that finds no threads, then one that finds a source.
import { mount, Text } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { CachedStartup } from "../src/ui/StoreStartup";

mount(() => {
  let opens = 0;
  return (
    <CachedStartup
      open={async () => (++opens === 1 ? null : new FakeDataSource({ empty: true }))}
      reset={async () => {}}
      render={() => <Text testID="startup-source">source</Text>}
    />
  );
});
