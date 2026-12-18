import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && !e.name.endsWith('.pyc'))
    .map(e => join(e.parentPath, e.name).slice(dir.length + 1)).sort();
}

export function differences(generated, root) {
  const expected = new Set(files(generated));
  const actual = new Set(files(root));
  const errors = [];
  for (const file of new Set([...expected, ...actual])) {
    if (!expected.has(file)) errors.push(['unexpected', file]);
    else if (!actual.has(file)) errors.push(['missing', file]);
    else if (!readFileSync(join(root, file)).equals(readFileSync(join(generated, file)))) {
      errors.push(['changed', file]);
    }
  }
  return errors;
}
