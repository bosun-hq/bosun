import { localStore } from "bosun/local-store";
import { Desktop } from "./Desktop";
import { sqliteChatSettings } from "./src/data/chatSettings";
import { CachedDataSource } from "./src/data/cached";
import { CachedStartup } from "./src/ui/StoreStartup";

export function CachedDesktop() {
  const chatSettings = sqliteChatSettings(localStore);
  return (
    <CachedStartup
      open={() => CachedDataSource.open(localStore)}
      reset={() => localStore.resetUnreadable()}
      render={(source) => <Desktop source={source} chatSettings={chatSettings} />}
    />
  );
}
