import { mount, Text } from "nsh";
import { StoreStartup } from "./src/ui/StoreStartup";

mount(() => {
  let attempts = 0;
  return (
    <StoreStartup
      open={() => {
        if (++attempts === 1) return new Promise((resolve) => setTimeout(() => resolve(null), 12_000));
        if (attempts === 2) return Promise.reject(new Error("STORE_BUSY"));
        return Promise.resolve(null);
      }}
      reset={async () => {}}
      render={() => <Text testID="startup-ready">Ready</Text>}
    />
  );
});
