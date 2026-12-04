import { mountClient } from "./ClientApp";
import { defaultStagingRelayUrl } from "../../packages/identity/src/staging-relay-default";

mountClient(
  process.env.BOSUN_CLIENT_ACCOUNT_URL ?? process.env.BOSUN_CLIENT_RELAY_URL ??
    defaultStagingRelayUrl,
  process.env.BOSUN_CLIENT_LIVE_RELAY_URL,
);
