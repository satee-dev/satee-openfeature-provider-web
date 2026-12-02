import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
for (const format of ["esm", "cjs"] as const) {
  await build({
    entryPoints: ["src/index.ts"],
    outfile: format === "esm" ? "dist/index.js" : "dist/index.cjs",
    bundle: true,
    format,
    platform: "neutral",
    target: "es2022",
    external: ["@openfeature/web-sdk"],
    logLevel: "warning",
  });
}
execFileSync("npx", ["--no", "--", "tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" });
// CommonJS consumers need declarations that TypeScript reads as CommonJS, so each one gets a .d.cts twin whose
// relative imports name the other twins.
for (const file of readdirSync("dist", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".d.ts"))) {
  const text = readFileSync(`dist/${file}`, "utf8").replace(/(["'])(\.{1,2}\/[^"']+)\.(?:ts|js)\1/g, "$1$2.cts$1");
  writeFileSync(`dist/${file.replace(/\.d\.ts$/, ".d.cts")}`, text);
}
