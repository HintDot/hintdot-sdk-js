/*
 * The OS version from the browser's client hints. The User-Agent cannot tell it: Chromium freezes Windows 11 as
 * "Windows NT 10.0" and macOS as 10_15_7. Only Chromium answers, and later than the page asks, so the first
 * session_start may go without it: the session's end carries it then.
 */

type HighEntropy = { platform?: string; platformVersion?: string }
type UaData = { getHighEntropyValues?: (hints: string[]) => Promise<HighEntropy> }

let known = ""

/** The OS version the browser has answered with, empty until then and in a browser without client hints. */
export function osVersion(): string {
  return known
}

/** Asks the browser once. A refusal (a site's Permissions-Policy) or no answer leaves the version empty. */
export function requestOsVersion(): void {
  try {
    const data = typeof navigator === "object"
      ? (navigator as Navigator & { userAgentData?: UaData }).userAgentData
      : undefined
    if (typeof data?.getHighEntropyValues !== "function") return
    data.getHighEntropyValues(["platformVersion"]).then((values) => {
      known = osVersionOf(values?.platform ?? "", values?.platformVersion ?? "")
    }, () => {
      /* No version: the browser refused the hint. */
    })
  } catch {
    /* No version: the browser threw on the request. */
  }
}

/**
 * The OS and its version as the other SDKs name them, empty when either is missing. Windows is named by the
 * platform version's major number, as Microsoft documents it: 13 and up is Windows 11, 1 to 10 Windows 10.
 */
export function osVersionOf(platform: string, platformVersion: string): string {
  if (!platform || !/^\d+(\.\d+)*$/.test(platformVersion)) return ""
  if (platform === "Windows") {
    const [major = 0, minor = 0] = platformVersion.split(".").map(Number)
    if (major >= 13) return "Windows 11"
    if (major > 0) return "Windows 10"
    return ["", "Windows 7", "Windows 8", "Windows 8.1"][minor] ?? ""
  }
  return `${platform} ${platformVersion.replace(/(\.0)+$/, "")}`
}
