import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

export default defineConfig({
  /* Relative paths, so the built folder runs from any address, as an itch.io upload does. */
  base: "./",
  resolve: {
    /*
     * The SDK as the repository's root builds it, without a dependency on the root: `file:../..` linked the
     * whole repository into node_modules, this example's node_modules with it, a loop without end.
     */
    alias: { "hintdot-sdk-js": fileURLToPath(new URL("../../dist/hintdot.esm.js", import.meta.url)) },
  },
  server: {
    /* The SDK's build is in the repository's root, outside this folder. */
    fs: { allow: ["../.."] },
  },
  build: {
    /* Phaser alone is about 1.2 MB minified. */
    chunkSizeWarningLimit: 1500,
  },
})
