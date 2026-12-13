/** A property value as the queue stores it. */
export type PropValue = string | number | boolean | null

/** Custom properties as the queue stores them. */
export type Props = Record<string, PropValue>

/**
 * The server's rules for event names and properties, checked before an event is queued: a typo shows as a
 * warning in the console instead of an event the server silently rejects.
 */
export const EventRules = {
  /** At most this many custom properties per event. */
  maxProps: 30,
  /** Property values are stored as text of at most this many characters. Longer ones are cut. */
  maxValueLength: 256,
  /** An error's stack is stored as text of at most this many characters. */
  maxStackLength: 16384,
} as const

const NAME = /^[A-Za-z0-9_.:-]{1,64}$/

/** The result of {@link checkEvent}: the cleaned properties, or why the server would reject the event. */
export type EventCheck = { props: Props; problem?: undefined } | { props?: undefined; problem: string }

/**
 * Checks an event. On success the properties are as the queue stores them: strings, finite numbers,
 * booleans and null kept, text cut to {@link EventRules.maxValueLength}, any other value written as JSON text
 * (an infinite or NaN number as null). The input is copied.
 */
export function checkEvent(name: unknown, props?: unknown): EventCheck {
  if (typeof name !== "string" || !NAME.test(name)) {
    return { problem: `Event name '${String(name)}' is invalid: use 1 to 64 letters, digits, '_', '.', ':' or '-'.` }
  }
  const clean: Props = {}
  if (props === undefined || props === null) return { props: clean }
  if (typeof props !== "object" || Array.isArray(props)) {
    return { problem: `Event '${name}' has properties that are not an object.` }
  }
  const entries = Object.entries(props as Record<string, unknown>)
  if (entries.length > EventRules.maxProps) {
    return { problem: `Event '${name}' has ${entries.length} properties: at most ${EventRules.maxProps} are accepted.` }
  }
  for (const [key, value] of entries) {
    if (!NAME.test(key)) {
      return { problem: `Event '${name}' has an invalid property key '${key}': use 1 to 64 letters, digits, '_', '.', ':' or '-'.` }
    }
    clean[key] = propValue(value)
  }
  return { props: clean }
}

/** `text` cut to `max` UTF-16 units, as the server counts. */
export function cut(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}

function propValue(value: unknown): PropValue {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") return cut(value, EventRules.maxValueLength)
  if (typeof value === "bigint") return cut(value.toString(), EventRules.maxValueLength)
  try {
    const json = JSON.stringify(value)
    return cut(json === undefined ? String(value) : json, EventRules.maxValueLength)
  } catch {
    try {
      return cut(String(value), EventRules.maxValueLength)
    } catch {
      return null
    }
  }
}
