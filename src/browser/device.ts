/*
 * What the game reports about the player's machine on session_start, under the keys the server moves into its
 * own columns, as HintDot's Unity SDK does. A value the browser does not give is left out. The browser and the
 * OS name come from the User-Agent on the server, the OS version from client hints.
 */

import { osVersion, requestOsVersion } from "./os-version"
import { physicalScreen } from "./screen-size"

requestOsVersion()

let graphics: Record<string, string> | null = null

/** The hardware, screen and language properties for `session_start`. */
export function deviceProps(): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  const nav = typeof navigator === "object" ? navigator : undefined
  if (nav) {
    if (typeof nav.hardwareConcurrency === "number" && nav.hardwareConcurrency > 0) props.cpu_cores = nav.hardwareConcurrency
    const memory = (nav as Navigator & { deviceMemory?: number }).deviceMemory
    if (typeof memory === "number" && memory > 0) props.ram_mb = Math.round(memory * 1024)
    if (nav.language) props.language = nav.language
    props.device_type = deviceType(nav)
  }
  if (typeof screen === "object" && screen.width > 0 && screen.height > 0) {
    const ratio = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1
    props.screen = physicalScreen(screen.width, screen.height, ratio)
  }
  Object.assign(props, graphicsProps())
  const os = osVersion()
  if (os) props.os_version = os
  return props
}

/* desktop, mobile or tablet, from the User-Agent: an iPad that calls itself a Mac has touch points. */
function deviceType(nav: Navigator): string {
  const ua = nav.userAgent || ""
  const hints = (nav as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)) return "tablet"
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return "tablet"
  if (hints?.mobile === true || /Mobi|iPhone|iPod|Android/i.test(ua)) return "mobile"
  return "desktop"
}

/*
 * The graphics card and API from a WebGL context made once per page: a page may hold only a few contexts, so
 * the SDK does not make one per session. Firefox and Safari give a generic name for privacy. The name goes as the
 * browser gives it: the server reads ANGLE's long description down to the card.
 */
function graphicsProps(): Record<string, string> {
  if (graphics) return graphics
  graphics = {}
  try {
    if (typeof document !== "object") return graphics
    const canvas = document.createElement("canvas")
    const gl2 = canvas.getContext("webgl2")
    const gl = gl2 ?? canvas.getContext("webgl")
    if (!gl) return graphics
    graphics.graphics_api = gl2 ? "WebGL 2" : "WebGL 1"
    const info = gl.getExtension("WEBGL_debug_renderer_info")
    const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
    const vendor = info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
    if (typeof renderer === "string" && renderer.trim()) graphics.gpu = renderer.trim()
    if (typeof vendor === "string" && vendor.trim()) graphics.gpu_vendor = vendor.trim()
    gl.getExtension("WEBGL_lose_context")?.loseContext()
  } catch {
    /* No graphics properties: the session goes without them. */
  }
  return graphics
}
