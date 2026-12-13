/** Shows a popup on each click of `button`: the error is queued, then sent, or why it is not. */
export function showErrorToasts(
  button: HTMLElement,
  hintdot: { readonly consent: string; status(): { queued: number; held: number } | null },
): void
