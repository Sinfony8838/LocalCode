import type { TSchema } from 'typebox';
import { Compile } from 'typebox/compile';

export interface ArgumentDiagnosis {
  valid: boolean;
  allowedKeys: string[];
  requiredKeys: string[];
  unknownKeys: string[];
  missingKeys: string[];
  suggestions: string[];
  rawErrors: string[];
}

interface SchemaPropertySpec {
  type?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  enum?: unknown[];
  anyOf?: SchemaPropertySpec[];
}

interface ObjectSchemaShape {
  properties?: Record<string, SchemaPropertySpec>;
  required?: string[];
}

const TOOL_PARAM_ALIASES: Record<string, Record<string, string>> = {
  search: {
    pattern: 'query',
    q: 'query',
    text: 'query',
    keyword: 'query',
    term: 'query',
    search: 'query',
    glob: 'includePattern',
    include: 'includePattern',
    filepattern: 'includePattern',
    file_pattern: 'includePattern',
    filter: 'includePattern',
    files: 'includePattern',
    dir: 'path',
    directory: 'path',
    folder: 'path',
    file: 'path',
    filepath: 'path',
    file_path: 'path',
    target: 'path',
    scope: 'path',
    regex: 'isRegex',
    useregex: 'isRegex',
    use_regex: 'isRegex',
    case_sensitive: 'caseSensitive',
    matchcase: 'caseSensitive',
    match_case: 'caseSensitive',
    ignorecase: 'caseSensitive',
    ignore_case: 'caseSensitive',
    context: 'contextLines',
    context_lines: 'contextLines',
    before: 'contextLines',
    after: 'contextLines',
    limit: 'maxResults',
    max_results: 'maxResults',
    topk: 'maxResults',
  },
  read_file: {
    file: 'path',
    filepath: 'path',
    file_path: 'path',
    filename: 'path',
    start: 'startLine',
    start_line: 'startLine',
    from: 'startLine',
    fromline: 'startLine',
    offset: 'startLine',
    line: 'startLine',
    limit: 'maxLines',
    max_lines: 'maxLines',
    lines: 'maxLines',
    count: 'maxLines',
    numlines: 'maxLines',
    endline: 'startLine + maxLines',
    end_line: 'startLine + maxLines',
    to: 'startLine + maxLines',
    toline: 'startLine + maxLines',
  },
  read_outline: {
    file: 'path',
    filepath: 'path',
    file_path: 'path',
    target: 'path',
  },
  list_files: {
    dir: 'path',
    directory: 'path',
    folder: 'path',
    target: 'path',
    deep: 'recursive',
    all: 'recursive',
  },
  edit_file: {
    file: 'path',
    filepath: 'path',
    file_path: 'path',
    old: 'oldText',
    old_text: 'oldText',
    oldstring: 'oldText',
    old_string: 'oldText',
    find: 'oldText',
    search: 'oldText',
    new: 'newText',
    new_text: 'newText',
    newstring: 'newText',
    new_string: 'newText',
    replace: 'newText',
    replacement: 'newText',
    changes: 'edits',
    hunks: 'edits',
    replacements: 'edits',
  },
  write_file: {
    file: 'path',
    filepath: 'path',
    file_path: 'path',
    text: 'content',
    data: 'content',
    body: 'content',
  },
  explore_codebase: {
    query: 'question',
    prompt: 'question',
    task: 'question',
    path: 'scopePath',
    scope: 'scopePath',
    scope_path: 'scopePath',
    dir: 'scopePath',
    directory: 'scopePath',
  },
  powershell: {
    cmd: 'command',
    script: 'command',
    dir: 'cwd',
    directory: 'cwd',
    workingdirectory: 'cwd',
    timeout: 'timeoutSeconds',
    timeout_seconds: 'timeoutSeconds',
  },
};

const validatorCache = new WeakMap<TSchema, ReturnType<typeof Compile>>();

function getValidator(schema: TSchema) {
  let validator = validatorCache.get(schema);
  if (!validator) {
    validator = Compile(schema);
    validatorCache.set(schema, validator);
  }
  return validator;
}

function describeRange(spec?: SchemaPropertySpec): string {
  if (!spec) return '';
  if (spec.minimum !== undefined && spec.maximum !== undefined) return `${spec.minimum}..${spec.maximum}`;
  if (spec.minimum !== undefined) return `>= ${spec.minimum}`;
  if (spec.maximum !== undefined) return `<= ${spec.maximum}`;
  if (spec.minLength !== undefined && spec.maxLength !== undefined) return `长度 ${spec.minLength}..${spec.maxLength}`;
  return '';
}

function describeExpectedType(spec?: SchemaPropertySpec): string {
  if (!spec) return '';
  if (Array.isArray(spec.anyOf) && spec.anyOf.length) {
    const literals = spec.anyOf
      .map(branch => (branch as { const?: unknown }).const)
      .filter(v => v !== undefined);
    if (literals.length) return literals.map(v => JSON.stringify(v)).join(' | ');
  }
  if (spec.type === 'integer') return '整数';
  if (spec.type === 'number') return '数字';
  if (spec.type === 'string') return '字符串';
  if (spec.type === 'boolean') return '布尔值';
  if (spec.type === 'array') return '数组';
  if (spec.type === 'object') return '对象';
  return '';
}

export function diagnoseToolArguments(toolName: string, schema: TSchema, args: unknown): ArgumentDiagnosis {
  const validator = getValidator(schema);
  const shape = schema as unknown as ObjectSchemaShape;
  const props = shape.properties ?? {};
  const allowedKeys = Object.keys(props);
  const requiredKeys = Array.isArray(shape.required) ? [...shape.required] : [];

  if (validator.Check(args)) {
    return { valid: true, allowedKeys, requiredKeys, unknownKeys: [], missingKeys: [], suggestions: [], rawErrors: [] };
  }

  const rawErrors = [...validator.Errors(args)].slice(0, 6).map(error => `${error.instancePath || '/'}: ${error.message}`);
  const suggestions: string[] = [];
  const unknownKeys: string[] = [];
  const missingKeys: string[] = [];

  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    suggestions.push('参数必须是 JSON 对象。');
    return { valid: false, allowedKeys, requiredKeys, unknownKeys, missingKeys, suggestions, rawErrors };
  }

  const record = args as Record<string, unknown>;
  const aliasMap = TOOL_PARAM_ALIASES[toolName] ?? {};
  const allowedSet = new Set(allowedKeys);

  for (const key of Object.keys(record)) {
    if (allowedSet.has(key)) continue;
    unknownKeys.push(key);
    const alias = key.toLowerCase();
    const mapped = Object.hasOwn(aliasMap, alias) ? aliasMap[alias] : undefined;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      suggestions.push('请移除未声明的参数。');
    } else if (typeof mapped === 'string') {
      if (mapped.includes('+')) {
        suggestions.push(`未知参数 "${key}"：请改用 ${mapped}（如 read_file 的 maxLines 上限 200，可分页读取）。`);
      } else {
        suggestions.push(`未知参数 "${key}"：请改用 "${mapped}"。`);
      }
    } else {
      suggestions.push(`未知参数 "${key}" 不被支持。`);
    }
  }

  for (const req of requiredKeys) {
    if (!(req in record) || record[req] === undefined) {
      missingKeys.push(req);
      suggestions.push(`缺少必填参数 "${req}"。`);
    }
  }

  for (const [key, value] of Object.entries(record)) {
    const spec = props[key];
    if (!Object.hasOwn(props,key) || !spec || value === undefined) continue;
    const range = describeRange(spec);
    if (spec.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        suggestions.push(`参数 "${key}" 必须是整数${range ? `（范围 ${range}）` : ''}，不要传字符串或小数。`);
      } else if ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum)) {
        suggestions.push(`参数 "${key}" 超出允许范围（${range}）。`);
      }
    } else if (spec.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        suggestions.push(`参数 "${key}" 必须是有限数字${range ? `（范围 ${range}）` : ''}。`);
      } else if ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum)) {
        suggestions.push(`参数 "${key}" 超出允许范围（${range}）。`);
      }
    } else if (spec.type === 'string') {
      if (typeof value !== 'string') {
        suggestions.push(`参数 "${key}" 必须是字符串。`);
      } else if (spec.minLength !== undefined && value.length < spec.minLength) {
        suggestions.push(`参数 "${key}" 不能为空字符串。`);
      } else if (spec.maxLength !== undefined && value.length > spec.maxLength) {
        suggestions.push(`参数 "${key}" 超过最大长度 ${spec.maxLength}。`);
      }
    } else if (spec.type === 'boolean' && typeof value !== 'boolean') {
      suggestions.push(`参数 "${key}" 必须是布尔值（true/false）。`);
    } else if (spec.type === 'array') {
      if (!Array.isArray(value)) {
        suggestions.push(`参数 "${key}" 必须是数组。`);
      } else if (spec.minItems !== undefined && value.length < spec.minItems) {
        suggestions.push(`参数 "${key}" 至少需要 ${spec.minItems} 项。`);
      } else if (spec.maxItems !== undefined && value.length > spec.maxItems) {
        suggestions.push(`参数 "${key}" 最多允许 ${spec.maxItems} 项。`);
      } else if (toolName === 'edit_file' && key === 'edits') {
        for (let i = 0; i < Math.min(value.length, 3); i++) {
          const item = value[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const itemRec = item as Record<string, unknown>;
          for (const itemKey of Object.keys(itemRec)) {
            if (itemKey === 'oldText' || itemKey === 'newText') continue;
            const mapped = Object.hasOwn(aliasMap, itemKey.toLowerCase()) ? aliasMap[itemKey.toLowerCase()] : undefined;
            if (mapped === 'oldText' || mapped === 'newText') {
              suggestions.push(`edits[${i}] 中的未知字段 "${itemKey}"：请改用 "${mapped}"。`);
            }
          }
        }
      }
    } else if (Array.isArray(spec.anyOf)) {
      const expected = describeExpectedType(spec);
      const allowedValues = spec.anyOf.map(b => (b as { const?: unknown }).const).filter(v => v !== undefined);
      if (allowedValues.length && !allowedValues.includes(value)) {
        if (toolName === 'search' && key === 'mode' && typeof value === 'string') {
          const lower = value.toLowerCase();
          if (lower === 'regex') {
            suggestions.push('参数 "mode" 不支持 "regex"；正则搜索使用 mode: "content" 并设 isRegex: true。');
            continue;
          }
          if (lower === 'files' || lower === 'file' || lower === 'filename' || lower === 'glob') {
            suggestions.push(`参数 "mode" 不支持 "${value}"；按文件名查找使用 mode: "path"。`);
            continue;
          }
        }
        suggestions.push(`参数 "${key}" 只能取 ${expected}。`);
      }
    }
  }

  return {
    valid: false,
    allowedKeys,
    requiredKeys,
    unknownKeys,
    missingKeys,
    suggestions: [...new Set(suggestions)].slice(0, 6),
    rawErrors,
  };
}

/**
 * Format an actionable validation error message that preserves exact prefixes
 * required by existing tests and telemetry classifiers.
 * - mode 'tools':  "工具 <name> 的参数无效，未执行。..."
 * - mode 'strict': 'Validation failed for tool "<name>": ...'
 */
export function formatArgumentValidationError(
  toolName: string,
  schema: TSchema,
  args: unknown,
  mode: 'tools' | 'strict' = 'tools',
): string {
  const diag = diagnoseToolArguments(toolName, schema, args);
  const allowedText = diag.allowedKeys.length ? `允许参数：${diag.allowedKeys.join(', ')}。` : '';
  const hintText = diag.suggestions.length ? diag.suggestions.join(' ') : '请按声明的参数格式纠正。';
  if (mode === 'strict') {
    const raw = diag.rawErrors.join('; ') || 'invalid arguments';
    return `Validation failed for tool "${toolName}": ${raw}. ${hintText} ${allowedText}`.trim();
  }
  return `工具 ${toolName} 的参数无效，未执行。${hintText} ${allowedText}`.trim();
}
