/*
 * The screen's size in physical pixels from what the browser gives: CSS pixels rounded to whole ones, and the
 * pixel ratio. Under a fractional ratio (Windows at 125% or 150%, a page zoom) multiplying back is up to half the
 * ratio off, so 1920x1080 at 1.65 came out 1921x1081.
 */

/* Room for the float error of the product, far below a pixel. */
const EPSILON = 1e-6

/** The physical `WIDTHxHEIGHT` of a screen of `width` by `height` CSS pixels at the pixel `ratio`. */
export function physicalScreen(width: number, height: number, ratio: number): string {
  return `${physicalSide(width, ratio)}x${physicalSide(height, ratio)}`
}

/*
 * One side. A whole ratio multiplies exactly. Under a fractional one the true size is within half the ratio of the
 * product, as the browser rounded it to a whole CSS pixel: of the whole numbers there, the one with the most
 * factors of 2 is taken, the nearest on a tie. Panel sizes are even, most of them many times over (1080, 1440,
 * 2400), and the neighbours a rounding error gives are not.
 */
function physicalSide(css: number, ratio: number): number {
  const exact = css * ratio
  if (Number.isInteger(ratio)) return Math.round(exact)
  const reach = ratio / 2 + EPSILON
  let best = Math.round(exact)
  for (let side = Math.ceil(exact - reach); side <= Math.floor(exact + reach); side++) {
    const better = twos(side) - twos(best) || Math.abs(best - exact) - Math.abs(side - exact)
    if (side > 0 && better > 0) best = side
  }
  return best
}

/* How many times 2 divides n: 0 for an odd n. */
function twos(n: number): number {
  let count = 0
  while (n > 0 && n % 2 === 0) {
    n /= 2
    count++
  }
  return count
}
