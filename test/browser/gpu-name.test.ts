import { describe, expect, it } from "vitest"
import { gpuName } from "../../src/browser/gpu-name"

describe("the graphics card's name", () => {
  it.each([
    [
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 Ti (0x00002C05) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "Google Inc. (NVIDIA)",
      "NVIDIA GeForce RTX 5070 Ti",
      "NVIDIA",
    ],
    [
      "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "Google Inc. (Intel)",
      "Intel(R) UHD Graphics 620",
      "Intel",
    ],
    [
      "ANGLE (AMD, AMD Radeon RX 6800 XT (0x000073BF) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.12027.9001)",
      "Google Inc. (AMD)",
      "AMD Radeon RX 6800 XT",
      "AMD",
    ],
    ["ANGLE (NVIDIA GeForce GTX 1060 6GB Direct3D11 vs_5_0 ps_5_0)", "Google Inc.", "NVIDIA GeForce GTX 1060 6GB", "Google Inc."],
    ["ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)", "Google Inc. (Apple)", "Apple M1 Pro", "Apple"],
    [
      "ANGLE (NVIDIA, Vulkan 1.3.242 (NVIDIA NVIDIA GeForce RTX 3080 (0x00002206)), NVIDIA)",
      "Google Inc. (NVIDIA)",
      "NVIDIA GeForce RTX 3080",
      "NVIDIA",
    ],
    [
      "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3080/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.54.03)",
      "Google Inc. (NVIDIA Corporation)",
      "NVIDIA GeForce RTX 3080",
      "NVIDIA Corporation",
    ],
    ["Adreno (TM) 650", "Qualcomm", "Adreno (TM) 650", "Qualcomm"],
    ["Apple GPU", "Apple Inc.", "Apple GPU", "Apple Inc."],
  ])("%s reads as the card alone", (renderer, vendor, gpu, gpuVendor) => {
    expect(gpuName(renderer, vendor)).toEqual({ gpu, gpuVendor })
  })
})
