import type { RandomSource } from "./host"

/**
 * A UUID version 7 (RFC 9562) for `time`: a millisecond timestamp, then random bits, so ids sort by time.
 */
export function uuidV7(time: number, random: RandomSource): string {
  const bytes: number[] = []
  for (let i = 0; i < 16; i++) bytes.push(Math.floor(random() * 256) & 0xff)
  let millis = Math.max(0, Math.floor(time))
  for (let i = 5; i >= 0; i--) {
    bytes[i] = millis % 256
    millis = Math.floor(millis / 256)
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The time a UUID v7 (or a name that starts with one) was made at. Null when it is not one. */
export function uuidTime(uuid: string): number | null {
  if (uuid.length < 13 || uuid[8] !== "-") return null
  const hex = uuid.slice(0, 8) + uuid.slice(9, 13)
  if (!/^[0-9a-f]{12}$/i.test(hex)) return null
  return parseInt(hex, 16)
}

/** A UTC time as the server reads it: ISO-8601 with milliseconds and `Z`. */
export function iso(time: number): string {
  return new Date(time).toISOString()
}

/**
 * The week an anonymous id belongs to: the Monday of the UTC calendar week holding `time`, as `yyyy-MM-dd`,
 * whose text order is time order. The server renews its anonymisation salt by this week by default: an id
 * that changed at another moment would split one player in two inside a period.
 */
export function anonymousWeekOf(time: number): string {
  const day = new Date(time)
  const sinceMonday = (day.getUTCDay() + 6) % 7
  const monday = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - sinceMonday))
  return monday.toISOString().slice(0, 10)
}

/**
 * A short, stable name for an API key's storage: FNV-1a, 32 bits twice with different offsets, as hex. One
 * prefix per key, so two games on one site never share a queue. Not a secret.
 */
export function keyHash(apiKey: string): string {
  const part = (seed: number) => {
    let hash = seed
    for (let i = 0; i < apiKey.length; i++) {
      hash ^= apiKey.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(16).padStart(8, "0")
  }
  return part(0x811c9dc5) + part(0x050c5d1f)
}
