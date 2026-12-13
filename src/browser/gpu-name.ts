/*
 * The graphics card as a native game names it. Chrome, Edge and Firefox draw WebGL through ANGLE and report its
 * whole description ("ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 Ti (0x00002C05) Direct3D11 vs_5_0 ps_5_0, D3D11)")
 * with the vendor as "Google Inc. (NVIDIA)". Kept as it is, one card would split into many rows in a report.
 */
export function gpuName(renderer: string, vendor: string): { gpu: string; gpuVendor: string } {
  const outerVendor = /^Google Inc\. \((.+)\)$/.exec(vendor.trim())
  let gpuVendor = outerVendor?.[1] ?? vendor.trim()
  const angle = /^ANGLE \((.*)\)$/.exec(renderer.trim())
  if (!angle?.[1]) return { gpu: renderer.trim(), gpuVendor }

  const parts = splitTopLevel(angle[1])
  let device = (parts.length > 1 ? parts[1] : parts[0]) ?? ""
  if (parts.length > 1) gpuVendor = parts[0] ?? gpuVendor

  const vulkan = /^Vulkan [\d.]+ \((.*)\)$/.exec(device)
  if (vulkan) {
    device = vulkan[1] ?? device
    if (device.startsWith(`${gpuVendor} `)) device = device.slice(gpuVendor.length + 1)
  }
  device = device
    .replace(/^ANGLE Metal Renderer: /, "")
    .replace(/ \(0x[0-9a-f]+\)/gi, "")
    .replace(/ Direct3D\d.*$/, "")
    .replace(/(\/(PCIe|SSE2))+$/i, "")
    .replace(/\s+/g, " ")
    .trim()
  return { gpu: device || renderer.trim(), gpuVendor }
}

/* Splits on the commas outside brackets: "Intel(R) UHD (0x5917)" stays one part. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "(") depth++
    else if (c === ")") depth = Math.max(0, depth - 1)
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(text.slice(start).trim())
  return parts
}
