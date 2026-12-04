import { host, mount, View } from "nsh";
import { AboutPage } from "../src/ui/settings/AboutPage";

// Synthetic build facts: `info=release`, `info=empty`, or (default) the app's own `appInfo()`.
const infos = {
  release: { version: "2.4.1", build: 87, development: false },
  empty: { version: null, build: null, development: false },
} as const;

mount(() => {
  const info = infos[host.params.info as keyof typeof infos];
  return <View testID="about-test-root" class="flex-1 bg-background p-6">
    <AboutPage info={info} />
  </View>;
});
