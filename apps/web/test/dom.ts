import '../../../packages/ui/test/dom.js';

// Use the same DOM realm for Radix controls, file input and React Hook Form.
for (const key of ['File', 'FileList', 'FileReader', 'Blob', 'FormData', 'HTMLFormElement', 'HTMLSelectElement'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
