import type { StackFrame } from "./errors"
import { iso } from "./ids"
import type { Props } from "./rules"

/** One event as the SDK queues and sends it: an object of the server's `events` array. */
export interface HintDotEvent {
  /** A UUID v7 chosen here, so the server can drop a resent copy. */
  eventId: string
  name: string
  /** When the event happened, device time. */
  clientTime: number
  /** The install id in full mode after consent. */
  installId: string | null
  /** The week's random id, sent when there is no install id. */
  anonId: string | null
  sessionId: string
  /** The event's number within its session, from 0. */
  seq: number
  appVersion: string
  platform: string
  engine: string
  engineVersion: string
  /** The install's number of the session, from 1, in full mode. 0 otherwise, not sent. */
  sessionNum: number
  props: Props
  /** An error's stack without queries. Empty for other events, not sent. */
  stack: string
  /** An error's frames, which the server groups it by. Empty for other events, not sent. */
  frames: StackFrame[]
  /**
   * The app's data epoch the event's level counts were made for: the server drops the counts when the app's data
   * was deleted since. Absent or null for an event without them, or before the SDK learned one, and then not sent.
   */
  dataEpoch?: number | null
}

/** The event as one line of JSON, without a line break. */
export function eventJson(e: HintDotEvent): string {
  const json: Record<string, unknown> = {
    event_id: e.eventId,
    name: e.name,
    client_timestamp: iso(e.clientTime),
  }
  if (e.installId) json.install_id = e.installId
  else if (e.anonId) json.anon_id = e.anonId
  json.session_id = e.sessionId
  json.seq = e.seq
  json.app_version = e.appVersion
  json.platform = e.platform
  if (e.engine) json.engine = e.engine
  if (e.engineVersion) json.engine_version = e.engineVersion
  if (e.sessionNum > 0) json.session_num = e.sessionNum
  if (e.dataEpoch != null) json.data_epoch = e.dataEpoch
  json.props = e.props
  if (e.stack) json.stack = e.stack
  if (e.frames.length > 0) json.frames = e.frames
  return JSON.stringify(json)
}
