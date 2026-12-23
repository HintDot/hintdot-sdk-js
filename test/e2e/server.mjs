/*
 * The end-to-end tests' server: the repository's files on two origins, so a game can run in an iframe of
 * another site as on itch.io (the portal page on PORTAL, the game on GAME), and a stub of HintDot's ingestion
 * endpoint that keeps every batch. GET /__events gives the events received (?key=hd_... only those sent with that
 * API key), POST /__reset forgets them, POST /__answer?status=503 sets the status of the next answers. Feedback
 * screenshots (POST /v1/feedback/{id}/screenshot) are kept too: GET /__screenshots?key=hd_... lists them, GET
 * /__screenshot?id=... gives one's JPEG, POST /__answer?status=503&kind=screenshot sets their answers' status. Saves
 * (POST /v1/feedback/{id}/save) are kept beside them: GET /__saves?key=hd_... lists them with their name, time and
 * content gunzipped.
 */
import { createServer } from "node:http"
import { gunzipSync } from "node:zlib"
import { readFile } from "node:fs/promises"
import { extname, join, normalize } from "node:path"

const ROOT = normalize(join(import.meta.dirname, "..", ".."))
const PORTAL = 4100
const GAME = 4101
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json" }

let events = []
let status = 202
let screenshots = []
let screenshotStatus = 201
let saves = []

function cors(response) {
  response.setHeader("Access-Control-Allow-Origin", "*")
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Api-Key, X-File-Name, X-Saved-At")
}

async function handle(request, response) {
  const url = new URL(request.url, "http://localhost")
  cors(response)
  if (request.method === "OPTIONS") return response.writeHead(204).end()
  if (url.pathname === "/v1/events" && request.method === "POST") {
    let body = ""
    for await (const chunk of request) body += chunk
    const batch = JSON.parse(body)
    if (status >= 200 && status < 300) events.push(...batch.events.map((e) => ({ ...e, _key: batch.api_key, _sdk: batch.sdk, _origin: request.headers.origin })))
    return response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ success: status < 300 }))
  }
  const upload = /^\/v1\/feedback\/([^/]+)\/screenshot$/.exec(url.pathname)
  if (upload && request.method === "POST") {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    if (screenshotStatus >= 200 && screenshotStatus < 300) {
      screenshots.push({ eventId: upload[1], key: request.headers["x-api-key"], type: request.headers["content-type"], bytes })
    }
    return response.writeHead(screenshotStatus).end()
  }
  const save = /^\/v1\/feedback\/([^/]+)\/save$/.exec(url.pathname)
  if (save && request.method === "POST") {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const bytes = Buffer.concat(chunks)
    saves.push({
      eventId: save[1],
      key: request.headers["x-api-key"],
      type: request.headers["content-type"],
      name: decodeURIComponent(request.headers["x-file-name"] ?? ""),
      savedAt: request.headers["x-saved-at"],
      head: [...bytes.subarray(0, 2)],
      text: gunzipSync(bytes).toString("utf8"),
    })
    return response.writeHead(201).end()
  }
  if (url.pathname === "/__saves") {
    const key = url.searchParams.get("key")
    return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(saves.filter((s) => !key || s.key === key)))
  }
  if (url.pathname === "/__screenshots") {
    const key = url.searchParams.get("key")
    const chosen = screenshots.filter((s) => !key || s.key === key)
      .map(({ eventId, key: sentKey, type, bytes }) => ({ eventId, key: sentKey, type, size: bytes.length, head: [...bytes.subarray(0, 3)] }))
    return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(chosen))
  }
  if (url.pathname === "/__screenshot") {
    const found = screenshots.find((s) => s.eventId === url.searchParams.get("id"))
    return found ? response.writeHead(200, { "Content-Type": "image/jpeg" }).end(found.bytes) : response.writeHead(404).end()
  }
  if (url.pathname === "/__events") {
    const key = url.searchParams.get("key")
    const chosen = key ? events.filter((e) => e._key === key) : events
    return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(chosen))
  }
  if (url.pathname === "/__reset") {
    events = []
    status = 202
    screenshots = []
    screenshotStatus = 201
    saves = []
    return response.writeHead(204).end()
  }
  if (url.pathname === "/__answer") {
    if (url.searchParams.get("kind") === "screenshot") screenshotStatus = Number(url.searchParams.get("status")) || 201
    else status = Number(url.searchParams.get("status")) || 202
    return response.writeHead(204).end()
  }
  const path = normalize(join(ROOT, decodeURIComponent(url.pathname)))
  if (!path.startsWith(ROOT) || path.includes("node_modules")) return response.writeHead(404).end()
  try {
    const file = await readFile(path)
    return response.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream" }).end(file)
  } catch {
    return response.writeHead(404).end()
  }
}

/* The game is opened as localhost, which a browser may look up as ::1: it listens on both loopbacks. */
for (const [port, host] of [[PORTAL, "127.0.0.1"], [GAME, "127.0.0.1"], [GAME, "::1"]]) {
  createServer((request, response) => {
    handle(request, response).catch(() => response.writeHead(500).end())
  }).on("error", () => {}).listen(port, host)
}
console.log(`e2e server on ${PORTAL} and ${GAME}`)
