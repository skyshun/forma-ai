import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/', pretendToBeVisual: true,
});

// Install before importing React DOM and Radix, which probe the DOM at module initialization.
Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
for (const key of [
  'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Node', 'NodeFilter',
  'Element', 'DocumentFragment', 'MutationObserver', 'getComputedStyle', 'CustomEvent',
  'EventTarget', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'requestAnimationFrame', 'cancelAnimationFrame',
] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
