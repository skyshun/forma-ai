import type { DataField } from '@forma-ai/schema';
import type { FieldValue } from '@forma-ai/ui';

export function displayValue(field: DataField, value: unknown): FieldValue {
  if (field.type === 'boolean') return value === true;
  if (value == null) return '';
  if (field.type === 'json') return JSON.stringify(value, null, 2);
  if (field.type === 'datetime') {
    const date = new Date(String(value));
    if (!Number.isFinite(date.getTime())) return '';
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  }
  return String(value);
}

function parseJson(input: string) {
  if (new TextEncoder().encode(input).length > 65_536) throw new Error('JSON 不能超过 64 KiB');
  try {
    return JSON.parse(input, (_, value: unknown) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new RangeError();
      }
      return value;
    }) as unknown;
  } catch (error) {
    if (error instanceof RangeError) throw new Error('JSON 嵌套过深或数字超出安全范围');
    throw new Error('请输入有效的 JSON');
  }
}

export function parseField(field: DataField, value: FieldValue): unknown {
  const { validation: rules, type } = field;
  if (type === 'boolean') return value === true;
  if (typeof value !== 'string' || value === '') {
    if (rules.required) throw new Error('此项必填');
    return null;
  }
  switch (type) {
    case 'text':
    case 'longtext': {
      const length = Array.from(value).length;
      if (rules.minLength != null && length < rules.minLength) throw new Error('至少输入 ' + rules.minLength + ' 个字符');
      if (rules.maxLength != null && length > rules.maxLength) throw new Error('最多输入 ' + rules.maxLength + ' 个字符');
      // Core validates metadata patterns using Go regexp. Do not evaluate them as JavaScript.
      return value;
    }
    case 'enum':
      if (!rules.enumOptions?.some(item => item.value === value)) throw new Error('请选择有效选项');
      return value;
    case 'integer':
    case 'decimal': {
      const number = Number(value);
      if (type === 'integer' && (!/^-?\d+$/.test(value) || number < -2147483648 || number > 2147483647)) {
        throw new Error('请输入 32 位整数');
      }
      if (type === 'decimal' && !/^-?\d+(\.\d+)?$/.test(value)) throw new Error('请输入十进制数字');
      if (rules.min != null && number < rules.min) throw new Error('不能小于 ' + rules.min);
      if (rules.max != null && number > rules.max) throw new Error('不能大于 ' + rules.max);
      // Core verifies exact decimal bounds. Never round the submitted value through a JS number.
      return type === 'integer' ? number : value;
    }
    case 'date':
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
          new Date(value).toISOString().slice(0, 10) !== value) throw new Error('请输入有效日期');
      return value;
    case 'datetime': {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime()) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value) ||
          displayValue(field, value) !== (value.length === 16 ? value + ':00' : value)) throw new Error('请输入有效时间');
      return date.toISOString();
    }
    case 'json': {
      const result = parseJson(value);
      if (result === null && rules.required) throw new Error('此项必填');
      return result;
    }
  }
}
