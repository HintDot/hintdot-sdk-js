/*
 * Captures real error stacks for the stack parser's tests: test/core/stacks/game.js, as written and minified by
 * esbuild, runs in Playwright's Chromium, Firefox and WebKit on a page of https://game.example.test, and each
 * case's stack, type and message go to test/core/stacks/<browser>.json. Run it again after a browser update:
 * `node scripts/capture-stacks.mjs` (a browser that does not start is skipped and keeps its old file).
 */
import { chromium, firefox, webkit } from "@playwright/test"
import { build } from "esbuild"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const DIR = join(import.meta.dirname, "..", "test", "core", "stacks")
const SITE = "https://game.example.test"
const PAGE = `${SITE}/play/index.html`

const source = await readFile(join(DIR, "game.js"), "utf8")
const minified = (await build({ stdin: { contents: source }, minify: true, format: "iife", write: false, target: "es2018" }))
  .outputFiles[0].text
const scripts = { "/play/game.js": source, "/play/game.min.js": minified }

/* The page: the game's script, then the page's own script that runs each case, as a game's loop calls its code. */
function html(script) {
  return `<!doctype html><title>stacks</title><script src="${script}"></script><script>
(async () => {
  const out = {}
  for (const [key, run] of Object.entries(window.stackCases)) {
    const error = await run()
    out[key] = { type: error.name, message: error.message, stack: error.stack }
  }
  window.stackResults = out
})()
</script>`
}

async function capture(browserType, name) {
  const browser = await browserType.launch()
  try {
    const result = {}
    for (const script of Object.keys(scripts)) {
      const page = await browser.newPage()
      await page.route(`${SITE}/**`, (route) => {
        const path = new URL(route.request().url()).pathname
        if (path === "/play/index.html") return route.fulfill({ contentType: "text/html", body: html(script) })
        return route.fulfill({ contentType: "text/javascript", body: scripts[path] ?? "" })
      })
      await page.goto(PAGE)
      result[script.slice(script.lastIndexOf("/") + 1)] = await page.waitForFunction(() => window.stackResults).then((h) => h.jsonValue())
      await page.close()
    }
    const version = browser.version()
    await writeFile(join(DIR, `${name}.json`), JSON.stringify({ browser: name, version, page: PAGE, cases: result }, null, 2) + "\n")
    console.log(`${name} ${version}: captured`)
  } finally {
    await browser.close()
  }
}

for (const [type, name] of [[chromium, "chromium"], [firefox, "firefox"], [webkit, "webkit"]]) {
  try {
    await capture(type, name)
  } catch (error) {
    console.warn(`${name}: skipped, ${error.message.split("\n")[0]}`)
  }
}
