import type { ClientIdentityPort } from "../identity";
import type { LimitSettings } from "./limits";

/** Account defaults for D3. The reminder remains device-local. */
export interface UsageLimitSettingsSource {
  read(): Pick<LimitSettings, "onLimit" | "subtasks"> | undefined;
  update(patch: Partial<Pick<LimitSettings, "onLimit" | "subtasks">>): Promise<void>;
  /** Stage an edit, or resend the last durable edit when the second argument is omitted. */
  publish(...args: Parameters<NonNullable<ClientIdentityPort["stageUsageLimitSetting"]>>): Promise<void>;
}
