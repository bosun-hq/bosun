// Grant integrity (protocol §10.5) for the Antigravity CLI: the managed-ACP check with agy's bound fields and edit
// comparison from `shapes.ts`.
import { GrantIntegrity } from "../managed-acp/grant-integrity.ts";
import { exactFields, sameEdit, type GrantedEdit } from "./shapes.ts";

export type { Breach } from "../managed-acp/grant-integrity.ts";

type Options = ConstructorParameters<typeof GrantIntegrity<GrantedEdit>>[0];

export class AgyTripwire extends GrantIntegrity<GrantedEdit> {
  constructor(options: Omit<Options, "shapes">) {
    super({ ...options, shapes: { exactFields, sameEdit } });
  }
}
