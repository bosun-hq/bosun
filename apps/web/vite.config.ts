/// <reference types="vitest/config" />
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { version } from "./package.json";

export interface ResolvedBosunApiOrigin {
  httpsOrigin: string;
  wssOrigin: string;
  host: string;
}

export interface ResolvedBosunCliRelease {
  releaseUrl: string;
  version: string;
}

const DEFAULT_RELAY_WSS_MARKER = 'export const DEFAULT_RELAY_URL = "wss://relay.bosun.sh";';
const SIGNIN_HTTPS_MARKER = 'trimmed === "https://relay.bosun.sh"';
const SIGNIN_HOST_MARKER = 'trimmed === "relay.bosun.sh"';
const SIGNIN_PLACEHOLDER_MARKER = 'placeholder="https://relay.bosun.sh"';
const CLI_RELEASE_MARKER = "export const BOSUN_CLI_RELEASE: MachineCliReleaseConfig | null = null;";
const CLI_RELEASE_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const CLI_RELEASE_SEGMENT = /^[A-Za-z0-9._~+-]+$/;
const CLI_RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/;

export function resolveBosunCliRelease(
  rawUrl: string | undefined,
  rawVersion: string | undefined,
): ResolvedBosunCliRelease | null {
  if (rawUrl === undefined) return null;
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: must not contain control characters");
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "") return null;
  if (/[\u0000-\u0020\u007f\\@?#"'`$&;|<>()]/.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: contains disallowed URL or shell characters");
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: must be an https:// release directory URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: malformed URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !parsed.hostname ||
    !CLI_RELEASE_HOST.test(parsed.hostname)
  ) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: must be a credential-free https:// release directory");
  }
  const normalizedPath = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  for (const segment of normalizedPath.split("/").filter(Boolean)) {
    if (segment === "." || segment === ".." || !CLI_RELEASE_SEGMENT.test(segment)) {
      throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: invalid path segment");
    }
  }
  const version = (rawVersion ?? "0.1.4").trim() || "0.1.4";
  if (!CLI_RELEASE_VERSION.test(version)) {
    throw new Error("Invalid VITE_BOSUN_CLI_VERSION: expected semver (e.g. 0.1.4 or 0.1.4-beta.1)");
  }
  return {
    releaseUrl: `${parsed.origin}${normalizedPath}`,
    version,
  };
}

export function resolveBosunApiOrigin(raw: string | undefined, allowLoopbackHttp = false): ResolvedBosunApiOrigin | null {
  if (raw === undefined) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not contain control characters");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  if (/[\u0000-\u0020\u007f]/.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not contain whitespace or control characters");
  }
  if (allowLoopbackHttp && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(trimmed)) {
    const { origin, host } = new URL(trimmed);
    return { httpsOrigin: origin, wssOrigin: `ws://${host}`, host };
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must be an https:// origin");
  }

  // Allow an empty path or a single trailing slash only; reject credentials, paths, queries, fragments, and backslashes.
  const withoutTrailingSlash = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  const authority = withoutTrailingSlash.slice("https://".length);
  if (!authority || /[/?#\\@]/.test(authority)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must be an origin without credentials, path, query, or hash");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: malformed URL");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: protocol must be https:");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not include credentials");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not include a path, query, or hash");
  }
  if (
    !parsed.hostname ||
    !parsed.host ||
    parsed.hostname === "." ||
    parsed.hostname.startsWith(".") ||
    parsed.hostname.endsWith("..") ||
    parsed.origin !== `https://${parsed.host}`
  ) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: invalid hostname");
  }

  return {
    httpsOrigin: parsed.origin,
    wssOrigin: `wss://${parsed.host}`,
    host: parsed.host,
  };
}

function replaceRequiredMarker(code: string, marker: string, replacement: string, fileLabel: string): string {
  const occurrences = code.split(marker).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `Failed to apply VITE_BOSUN_API_ORIGIN in ${fileLabel}: expected 1 occurrence of ${marker}, found ${occurrences}`,
    );
  }
  return code.replace(marker, () => replacement);
}

function bosunApiOriginPlugin(apiOrigin: ResolvedBosunApiOrigin, verifyOnBuildEnd: boolean): Plugin {
  let transformedWebAccount = false;
  let transformedSignIn = false;

  return {
    name: "bosun-api-origin",
    enforce: "pre",
    transform(code, id) {
      const cleanId = (id.split("?", 1)[0] ?? id).replaceAll("\\", "/");
      if (
        cleanId.endsWith("/packages/client-core/src/web-account.ts") ||
        cleanId.endsWith("/@bosun/client-core/src/web-account.ts")
      ) {
        transformedWebAccount = true;
        return {
          code: replaceRequiredMarker(
            code,
            DEFAULT_RELAY_WSS_MARKER,
            `export const DEFAULT_RELAY_URL = ${JSON.stringify(apiOrigin.wssOrigin)};`,
            "packages/client-core/src/web-account.ts",
          ),
          map: null,
        };
      }
      if (cleanId.endsWith("/apps/web/src/screens/SignInScreen.tsx")) {
        transformedSignIn = true;
        let next = replaceRequiredMarker(
          code,
          SIGNIN_HTTPS_MARKER,
          `trimmed === ${JSON.stringify(apiOrigin.httpsOrigin)}`,
          "apps/web/src/screens/SignInScreen.tsx",
        );
        next = replaceRequiredMarker(
          next,
          SIGNIN_HOST_MARKER,
          `trimmed === ${JSON.stringify(apiOrigin.host)}`,
          "apps/web/src/screens/SignInScreen.tsx",
        );
        next = replaceRequiredMarker(
          next,
          SIGNIN_PLACEHOLDER_MARKER,
          `placeholder=${JSON.stringify(apiOrigin.httpsOrigin)}`,
          "apps/web/src/screens/SignInScreen.tsx",
        );
        return { code: next, map: null };
      }
      return null;
    },
    buildEnd(error) {
      if (error || !verifyOnBuildEnd) return;
      if (!transformedWebAccount || !transformedSignIn) {
        throw new Error(
          `Failed to apply VITE_BOSUN_API_ORIGIN during build (web-account=${transformedWebAccount}, SignInScreen=${transformedSignIn})`,
        );
      }
    },
  };
}

function bosunCliReleasePlugin(release: ResolvedBosunCliRelease, verifyOnBuildEnd: boolean): Plugin {
  let transformedOnboarding = false;
  return {
    name: "bosun-cli-release",
    enforce: "pre",
    transform(code, id) {
      const cleanId = (id.split("?", 1)[0] ?? id).replaceAll("\\", "/");
      if (
        cleanId.endsWith("/packages/client-core/src/machine-onboarding.ts") ||
        cleanId.endsWith("/@bosun/client-core/src/machine-onboarding.ts")
      ) {
        transformedOnboarding = true;
        return {
          code: replaceRequiredMarker(
            code,
            CLI_RELEASE_MARKER,
            `export const BOSUN_CLI_RELEASE: MachineCliReleaseConfig | null = ${JSON.stringify(release)};`,
            "packages/client-core/src/machine-onboarding.ts",
          ),
          map: null,
        };
      }
      return null;
    },
    buildEnd(error) {
      if (error || !verifyOnBuildEnd) return;
      if (!transformedOnboarding) {
        throw new Error("Failed to apply VITE_BOSUN_CLI_RELEASE_URL during build");
      }
    },
  };
}

/** The commit that a build is made from. Empty where there is no repository. */
function buildCommit(): string {
  const given = process.env.BOSUN_BUILD_COMMIT;
  if (given) return given.slice(0, 7);
  try {
    return execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: configDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const configDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, configDir, "VITE_");
  const rawApiOrigin =
    process.env.VITE_BOSUN_API_ORIGIN !== undefined
      ? process.env.VITE_BOSUN_API_ORIGIN
      : env.VITE_BOSUN_API_ORIGIN;
  const apiOrigin = resolveBosunApiOrigin(rawApiOrigin, command === "serve");
  const rawCliReleaseUrl =
    process.env.VITE_BOSUN_CLI_RELEASE_URL !== undefined
      ? process.env.VITE_BOSUN_CLI_RELEASE_URL
      : env.VITE_BOSUN_CLI_RELEASE_URL;
  const rawCliVersion =
    process.env.VITE_BOSUN_CLI_VERSION !== undefined
      ? process.env.VITE_BOSUN_CLI_VERSION
      : env.VITE_BOSUN_CLI_VERSION;
  const cliRelease = resolveBosunCliRelease(rawCliReleaseUrl, rawCliVersion);

  return {
    define: { __BOSUN_WEB_VERSION__: JSON.stringify(version), __BOSUN_WEB_BUILD__: JSON.stringify(buildCommit()) },
    plugins: [
      ...(apiOrigin ? [bosunApiOriginPlugin(apiOrigin, command === "build")] : []),
      ...(cliRelease ? [bosunCliReleasePlugin(cliRelease, command === "build")] : []),
      react(),
    ],
    ...(apiOrigin || cliRelease ? { optimizeDeps: { exclude: ["@bosun/client-core"] } } : {}),
    server: {
      host: "127.0.0.1",
      port: 5173,
    },
    build: {
      target: "es2022",
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks: {
            vendor: ["react", "react-dom", "lucide-react"],
            markdown: ["react-markdown", "remark-gfm", "remark-cjk-friendly", "highlight.js", "lowlight", "katex"],
          },
        },
      },
    },
    test: {
      environment: "happy-dom",
      globals: true,
      setupFiles: ["./src/test/setup.ts"],
      include: ["src/**/*.test.{ts,tsx}"],
    },
  };
});
