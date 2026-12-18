import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActionSchema, DataSchema, ViewSchema } from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemasRoot = resolve(__dirname, '../../../examples/schemas');

if (!existsSync(schemasRoot)) {
  console.error(`[validate-examples] directory not found: ${schemasRoot}`);
  process.exit(1);
}

const dirs = readdirSync(schemasRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
if (dirs.length === 0) {
  console.error('[validate-examples] no example schema directories found');
  process.exit(1);
}

for (const dir of dirs) {
  const base = resolve(schemasRoot, dir.name);
  const dataRaw = JSON.parse(readFileSync(resolve(base, 'data.json'), 'utf8'));
  const viewRaw = JSON.parse(readFileSync(resolve(base, 'view.json'), 'utf8'));
  const actionRaw = JSON.parse(readFileSync(resolve(base, 'action.json'), 'utf8'));

  const data = DataSchema.parse(dataRaw);
  const view = ViewSchema.parse(viewRaw);
  const action = ActionSchema.parse(actionRaw);

  if (data.resource !== view.resource || data.resource !== action.resource) {
    throw new Error(`[${dir.name}] resource mismatch across data/view/action schemas`);
  }

  const fieldNames = new Set(data.fields.map((f) => f.name));
  for (const col of view.columns) {
    if (!fieldNames.has(col.field)) {
      throw new Error(`[${dir.name}] view column references unknown field: ${col.field}`);
    }
  }
  for (const flt of view.filters) {
    if (!fieldNames.has(flt.field)) {
      throw new Error(`[${dir.name}] view filter references unknown field: ${flt.field}`);
    }
  }
  for (const sec of view.form.sections) {
    for (const f of sec.fields) {
      if (!fieldNames.has(f.field)) {
        throw new Error(`[${dir.name}] form field references unknown field: ${f.field}`);
      }
    }
  }
  for (const act of action.actions) {
    if (act.handler.kind === 'builtin_export' && act.handler.columns) {
      for (const col of act.handler.columns) {
        if (!fieldNames.has(col)) {
          throw new Error(`[${dir.name}] export action references unknown column: ${col}`);
        }
      }
    }
  }

  console.log(`[validate-examples] OK: ${dir.name} (resource=${data.resource}, fields=${data.fields.length}, actions=${action.actions.length})`);
}
