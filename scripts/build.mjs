/*
 * Builds what a game ships: one minified file for a <script> tag (window.HintDot) and an ES module
 * for bundlers, both from src/index.ts, plus the type declarations. No runtime dependency goes in.
 */
import { build } from "esbuild"
import { execFileSync } from "node:child_process"
import { copyFileSync, readFileSync, rmSync } from "node:fs"

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const common = {
  entryPoints: ["src/index.ts"],
  bundle: true,
  target: "es2018",
  define: { __SDK_VERSION__: JSON.stringify(version) },
  legalComments: "none",
}

rmSync("dist", { recursive: true, force: true })
await build({ ...common, outfile: "dist/hintdot.min.js", format: "iife", globalName: "HintDotSdk", minify: true,
  footer: { js: "window.HintDot=HintDotSdk.HintDot;" } })
await build({ ...common, outfile: "dist/hintdot.esm.js", format: "esm" })
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" })

/* The examples load the file from their own folder, as a game ships it. The copies are not committed. */
for (const example of ["canvas", "playground"]) copyFileSync("dist/hintdot.min.js", `examples/${example}/hintdot.min.js`)
