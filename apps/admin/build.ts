import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";

/** The script and the styles of the pages under /admin, by file name. */
export async function buildAdmin(): Promise<Record<string, Uint8Array<ArrayBuffer>>> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "src/client.tsx")],
    root: join(import.meta.dir, "src"),
    target: "browser",
    minify: true,
    naming: "[name].[ext]",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [tailwind],
  });
  if (!result.success) throw new AggregateError(result.logs, "Could not build the admin pages");
  return Object.fromEntries(await Promise.all(result.outputs.map(async output => [output.path.replace(/^.*\//, ""), new Uint8Array(await output.arrayBuffer())] as const)));
}

if (import.meta.main) {
  const dist = join(import.meta.dir, "dist");
  await mkdir(dist, { recursive: true });
  for (const [name, bytes] of Object.entries(await buildAdmin())) {
    await Bun.write(join(dist, name), bytes);
    console.log(`${name} ${bytes.length}`);
  }
}
