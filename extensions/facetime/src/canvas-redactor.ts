const REDACTED = "[redacted]";
const PATH_REDACTED = "[redacted path]";

const SENSITIVE_COMPONENT =
  /^(?:\.env(?:\.[\w.-]*)?|(?:credentials|secrets)(?:[._-][\w.-]+)?|(?:credential|secret)[._-][\w.-]+|auth\.json|openclaw\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|[^/\\]+\.(?:pem|p12|pfx|key))$/iu;

function hasSensitivePath(value: string): boolean {
  return value
    .split(/[\s/\\"'`=,:;()[\]{}<>|?!#&]+/u)
    .some((part) => SENSITIVE_COMPONENT.test(part));
}

function redactEntropy(value: string): string {
  return value.replace(/[A-Za-z0-9_+/=-]{25,}/gu, (word) => {
    // Long syntactic names and repeated prose are common. Only keep low-entropy runs.
    const counts = new Map<string, number>();
    for (const char of word) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    let entropy = 0;
    for (const count of counts.values()) {
      const p = count / word.length;
      entropy -= p * Math.log2(p);
    }
    return entropy >= 3.5 ? REDACTED : word;
  });
}

/** Redacts credential-shaped text before it can enter any canvas message. */
export function redactCanvasText(value: string): string {
  return redactEntropy(
    value
      .replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gu, REDACTED)
      .replace(
        /\b(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+)\s+[A-Za-z0-9+/=]+[^\r\n<]*/gu,
        REDACTED,
      )
      .replace(/\bBearer\s+[^\s"'`,;<>]+/giu, REDACTED)
      .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, REDACTED)
      .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]+/giu, REDACTED)
      .replace(/\b((?:https?|wss?):\/\/)[^/\s"'`<>@]+@/giu, "$1")
      .replace(
        /(\b(?:https?|wss?):\/\/[^\s"'`<>?#]*|(?<![A-Za-z0-9_./%-])\/[A-Za-z0-9_./%-]+)\?[^\s"'`<>#]*/giu,
        "$1",
      )
      .replace(/(?<![A-Za-z0-9._/-])([A-Za-z0-9._/-]+)\?[A-Za-z0-9._%-]+=[^\s"'`<>#]*/gu, "$1")
      .replace(
        /(^|[\s;"'`])(?:[A-Z_][A-Z0-9_]*|[\w-]*(?:token|secret|password|api[_-]?key)[\w-]*)=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;<>"'`]+)/gu,
        `$1${REDACTED}`,
      )
      .replace(/\/root\/\.openclaw(?=[/\s"'`<]|$)/gu, "badclaw:")
      .replace(/(?:\/(?:Users|home)\/[^/\s"'`<>]+|\/root)(?=[/\s"'`<>]|$)/gu, "~")
      .replace(/(?:\b[a-zA-Z]:[\\/]|(?:~|\.{1,2})?[\\/])?[^\s"'`=,:;()[\]{}<>|?!#&]+/gu, (word) =>
        hasSensitivePath(word) ? PATH_REDACTED : word,
      ),
  );
}

const SAFE_EXEC = new Set([
  "bash",
  "bun",
  "cargo",
  "cat",
  "curl",
  "docker",
  "fd",
  "find",
  "gh",
  "git",
  "go",
  "grep",
  "head",
  "ls",
  "make",
  "node",
  "npm",
  "pnpm",
  "python",
  "python3",
  "rg",
  "sh",
  "tail",
  "uv",
  "yarn",
  "zsh",
]);
// A single arbitrary command argument could be a credential, file, URL, or user content.
const SAFE_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  bun: ["run", "test", "x"],
  cargo: ["build", "check", "clippy", "fmt", "run", "test"],
  docker: ["build", "compose", "inspect", "logs", "ps", "run"],
  gh: ["api", "issue", "pr", "repo", "run", "workflow"],
  git: [
    "add",
    "branch",
    "diff",
    "fetch",
    "log",
    "pull",
    "push",
    "rev-parse",
    "show",
    "status",
    "switch",
  ],
  go: ["build", "run", "test", "vet"],
  npm: ["exec", "install", "pack", "run", "test"],
  pnpm: ["build", "exec", "install", "lint", "pack", "run", "test", "typecheck"],
  uv: ["run", "sync", "tool"],
  yarn: ["build", "install", "run", "test"],
};

export function redactCanvasTool(tool: string): string {
  const safe = redactCanvasText(tool);
  return safe === REDACTED || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u.test(safe) ? "tool" : safe;
}

/** Pick a summary from input fields only. Raw results never enter this function. */
export function redactCanvasTarget(tool: string, input: unknown): string | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  const args = input as Record<string, unknown>;
  const exec = tool === "exec" || tool === "shell" || tool === "bash";
  const target = exec ? args.command : (args.path ?? args.file_path ?? args.filePath ?? args.url);
  if (typeof target !== "string" || !target.trim()) {
    return null;
  }
  if (hasSensitivePath(target)) {
    return PATH_REDACTED;
  }
  if (exec) {
    const [executable, subcommand = ""] = target.trim().slice(0, 256).split(/\s+/u, 2);
    const binary = executable?.split(/[/\\]/u).at(-1);
    if (!binary || !SAFE_EXEC.has(binary)) {
      return null;
    }
    return SAFE_SUBCOMMANDS[binary]?.includes(subcommand) ? `${binary} ${subcommand}` : binary;
  }
  return (
    redactCanvasText(target)
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim()
      .slice(0, 96) || null
  );
}
