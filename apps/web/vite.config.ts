/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

export interface ResolvedBosunApiOrigin {
  httpsOrigin: string;
  wssOrigin: string;
  host: string;
}

const DEFAULT_RELAY_WSS_MARKER = 'export const DEFAULT_RELAY_URL = "wss://relay.bosun.sh";';
const SIGNIN_HTTPS_MARKER = 'trimmed === "https://relay.bosun.sh"';
const SIGNIN_HOST_MARKER = 'trimmed === "relay.bosun.sh"';
const SIGNIN_PLACEHOLDER_MARKER = 'placeholder="https://relay.bosun.sh"';

export function resolveBosunApiOrigin(raw: string | undefined): ResolvedBosunApiOrigin | null {
  if (raw === undefined) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not contain control characters");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  if (/[\u0000-\u0020\u007f]/.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_API_ORIGIN: must not contain whitespace or control characters");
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

const configDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, configDir, "VITE_");
  const rawApiOrigin =
    process.env.VITE_BOSUN_API_ORIGIN !== undefined
      ? process.env.VITE_BOSUN_API_ORIGIN
      : env.VITE_BOSUN_API_ORIGIN;
  const apiOrigin = resolveBosunApiOrigin(rawApiOrigin);

  return {
    plugins: [...(apiOrigin ? [bosunApiOriginPlugin(apiOrigin, command === "build")] : []), react()],
    ...(apiOrigin ? { optimizeDeps: { exclude: ["@bosun/client-core"] } } : {}),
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
            markdown: ["react-markdown", "remark-gfm", "remark-cjk-friendly", "highlight.js"],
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
