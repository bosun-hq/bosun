// How a person signs a runtime in on its own machine, and what Bosun says about whose subscription or key it runs on.
// The commands are the runtimes' own, shown as text to copy: Bosun neither runs nor types them. Which runtime has which
// is in data/runtime-registry.ts. Pure data, no UI imports.
import { runtimeById, type SignInCommand } from "./runtime-registry";

export type { SignInCommand };

/** Shown with one machine's runtimes in settings on desktop and phone. */
export const RUNTIME_CREDENTIAL_STATEMENT =
  "此机器上的智能体使用你自己的订阅或 API 密钥，凭据只由运行时保存在这台机器上；Bosun 不代理、不保存、也不转售模型访问。";
/** The same where the page lists several machines, so that "此机器" would name none of them. */
export const RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES =
  "智能体使用你自己的订阅或 API 密钥，凭据只由运行时保存在它所在的机器上；Bosun 不代理、不保存、也不转售模型访问。";

const none: readonly SignInCommand[] = [];

/** A runtime without a known sign-in command lists none. */
export function signInCommands(runtime: string): readonly SignInCommand[] {
  return runtimeById(runtime)?.signIn ?? none;
}
