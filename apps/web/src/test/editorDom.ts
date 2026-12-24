/** What the page editor needs from the browser that jsdom doesn't have. */
export function stubEditorDom(): void {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver ??= Observer as never
  globalThis.IntersectionObserver ??= Observer as never
  Range.prototype.getClientRects ??= () => [] as never
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
  document.elementFromPoint ??= () => null
}
