const MAX_SOURCE_LENGTH = 16_384;
const MAX_SEGMENTS = 64;
const MAX_ARGUMENTS = 256;

const opaqueCommands = new Set([
  "!", "if", "then", "elif", "else", "fi", "for", "select", "while", "until",
  "do", "done", "case", "esac", "function", "coproc",
  "time", "command", "builtin", "exec", "env", "eval", ".", "source",
  "sudo", "doas", "su", "runuser", "nohup", "nice", "timeout", "stdbuf", "setsid", "xargs",
  "sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "csh", "tcsh", "busybox", "toybox",
]);

// Parsed Bash source supplies restrictive matches only. It is not trusted argv.
export function parseApprovalCommandSegments(source: string): string[][] | undefined {
  if (source.length > MAX_SOURCE_LENGTH || /[\x00-\x08\x0b-\x1f\x7f]/.test(source)) return undefined;

  const segments: string[][] = [];
  let argv: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: "'" | '"' | undefined;
  let needsCommand = false;

  function finishWord(): boolean {
    if (!wordStarted) return true;
    if (argv.length === MAX_ARGUMENTS) return false;
    argv.push(word);
    word = "";
    wordStarted = false;
    return true;
  }

  function finishCommand(): boolean {
    if (!finishWord() || argv.length === 0 || segments.length === MAX_SEGMENTS) return false;
    const command = argv[0]!;
    const basename = command.slice(command.lastIndexOf("/") + 1);
    if (!basename || /^[a-zA-Z_][a-zA-Z_0-9]*\+?=/.test(command) || opaqueCommands.has(basename)) {
      return false;
    }
    segments.push(argv);
    argv = [];
    needsCommand = false;
    return true;
  }

  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === quote) {
      quote = undefined;
      continue;
    }
    if (quote === "'") {
      word += char;
      continue;
    }
    if (char === "\\") {
      const next = source[i + 1];
      if (next === undefined) return undefined;
      if (next === "\n") {
        i++;
        continue;
      }
      wordStarted = true;
      if (quote === '"' && !['$', '`', '"', "\\"].includes(next)) {
        word += char;
      } else {
        word += next;
        i++;
      }
      continue;
    }
    if (char === "$" || char === "`") return undefined;
    if (quote === '"') {
      word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      wordStarted = true;
      quote = char;
      continue;
    }
    if (char === " " || char === "\t") {
      if (!finishWord()) return undefined;
      continue;
    }
    if (char === "\n") {
      if ((wordStarted || argv.length > 0) && !finishCommand()) return undefined;
      continue;
    }
    if (char === ";" || char === "|" || char === "&") {
      const next = source[i + 1];
      if (char === "&" && next !== "&") return undefined;
      if (char === "|" && next === "&") return undefined;
      if (!finishCommand()) return undefined;
      needsCommand = char !== ";";
      if (needsCommand && char === next) i++;
      continue;
    }
    if ("<>(){}*?[]~".includes(char) || (char === "#" && !wordStarted)) return undefined;
    wordStarted = true;
    word += char;
  }

  if (quote || ((wordStarted || argv.length > 0) && !finishCommand()) || needsCommand) return undefined;
  return segments.length > 0 ? segments : undefined;
}
