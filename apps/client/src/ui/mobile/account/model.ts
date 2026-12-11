// The pure parts of the iPhone account pages (Mobile-Account-Flow): what the person typed is checked here, and
// what the flows give is turned into the strings the pages draw. Nothing here reads or keeps a secret.
import type { EnrollmentError } from "../../../enrollment/adapter";
import { recoveryGroupInput } from "../../../enrollment/recovery-group";

/** The same address check as the desktop sign-in form. */
export const isEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

/** "482913" as the sheet draws it: two groups of three ("482 913"). Anything else is shown as it came. */
export const sasGroups = (sas: string): string => /^\d{6}$/.test(sas) ? `${sas.slice(0, 3)} ${sas.slice(3)}` : sas;

/** What a screen reader says for the number: digit by digit, as the board's `aria-label`. */
export const sasSpoken = (sas: string): string => `确认数字 ${[...sas].join(" ")}`;

/** The text copy and the password manager get: the eight groups joined as the desktop joins them. */
export const recoveryText = (groups: readonly string[]): string => groups.join("-");

/** The host of a relay endpoint (`wss://relay.example.test/ws` is `relay.example.test`); empty when it is not an address. */
export function relayHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return ""; }
}

/** Whole seconds until a deadline, never below zero. */
export const secondsUntil = (deadline: number, now: number): number => Math.max(0, Math.ceil((deadline - now) / 1_000));

/** "请求将在 4:52 后过期": the countdown is text, not a colour (Desktop-Join-Approval). */
export function expiryText(deadline: number, now: number): string {
  const seconds = secondsUntil(deadline, now);
  return `请求将在 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后过期`;
}

/** The iPhone approval sheet (#302): the step shown. Digits, a preview, a client or a machine to decide on are in progress; the rest hold nothing. */
export function approvalSheetDirty(step: ApprovalStep["kind"]): boolean {
  return step === "sas" || step === "preview" || step === "client" || step === "machine";
}

/** The recovery-group field takes four letters or digits: full-width ones become ASCII, separators go, and the whole
 * recovery code pasted gives group `group` (`recoveryGroupInput`). */
export const cleanGroup = (value: string, group = 1): string => recoveryGroupInput(value, group);

/** What the sponsor flow shows in the approval sheet, from its panel. */
export type ApprovalStep =
  | { kind: "connecting" }
  | { kind: "sas"; sas: string; expiresAt: number }
  | {
      kind: "preview";
      device: string;
      role: "client" | "machine";
      name: string;
      platform: string;
      sas: string;
      choices: readonly [string, string, string];
      expiresAt: number;
      wrongAttempts: number;
    }
  | { kind: "client"; name: string; platform: string; device: string }
  | { kind: "machine"; name: string; platform: string; detail?: string; idCode?: readonly string[] }
  | { kind: "ended"; error: EnrollmentError | null };

type PanelLike =
  | {
      kind: string; sas?: string; expiresAt?: number; name?: string; platform?: string; device?: string;
      role?: "client" | "machine"; choices?: readonly [string, string, string]; wrongAttempts?: number;
      detail?: string; idCode?: readonly string[];
    }
  | null;

/** The sheet's step for the sponsor panel. A missing panel is an ended request: finished (no error) or failed (with it). */
export function approvalStep(panel: PanelLike, error: EnrollmentError | null): ApprovalStep {
  if (!panel) return { kind: "ended", error };
  switch (panel.kind) {
    case "sas": return { kind: "sas", sas: panel.sas ?? "", expiresAt: panel.expiresAt ?? 0 };
    case "preview": return {
      kind: "preview",
      device: panel.device ?? "",
      role: panel.role ?? "client",
      name: panel.name ?? "",
      platform: panel.platform ?? "",
      sas: panel.sas ?? "",
      choices: panel.choices ?? [panel.sas ?? "", "", ""],
      expiresAt: panel.expiresAt ?? 0,
      wrongAttempts: panel.wrongAttempts ?? 0,
    };
    case "confirm-client": return { kind: "client", name: panel.name ?? "", platform: panel.platform ?? "", device: panel.device ?? "" };
    case "confirm-machine": return {
      kind: "machine", name: panel.name ?? "", platform: panel.platform ?? "",
      ...(panel.detail !== undefined && { detail: panel.detail }), ...(panel.idCode !== undefined && { idCode: panel.idCode }),
    };
    default: return { kind: "connecting" };
  }
}
