/** Tiny argv parser: positionals plus `--flag`, `--key value`, `--key=value`, `-n 5`. */
export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | true>;
}

export interface ParseSpec {
  /** Options that take a value, by name without dashes (e.g. "n", "bin"). */
  valued?: readonly string[];
  /** Short aliases, e.g. { f: "follow" }. */
  aliases?: Record<string, string>;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export function parseArgs(argv: readonly string[], spec: ParseSpec = {}): ParsedArgs {
  const valued = new Set(spec.valued ?? []);
  const aliases = spec.aliases ?? {};
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const body = arg.replace(/^--?/, "");
    const eq = body.indexOf("=");
    const rawName = eq >= 0 ? body.slice(0, eq) : body;
    const name = aliases[rawName] ?? rawName;
    if (name.length === 0) throw new UsageError(`invalid option: ${arg}`);
    if (valued.has(name)) {
      let value: string | undefined;
      if (eq >= 0) value = body.slice(eq + 1);
      else value = argv[++i];
      if (value === undefined) throw new UsageError(`option --${name} needs a value`);
      flags.set(name, value);
    } else {
      if (eq >= 0) throw new UsageError(`option --${name} does not take a value`);
      flags.set(name, true);
    }
  }
  return { positionals, flags };
}

export function rejectUnknown(args: ParsedArgs, allowed: readonly string[]): void {
  for (const name of args.flags.keys()) {
    if (!allowed.includes(name)) throw new UsageError(`unknown option: --${name}`);
  }
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === "string" ? v : undefined;
}
