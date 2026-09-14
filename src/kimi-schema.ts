/**
 * Dereference all `$ref` references in a JSON Schema by inlining definitions
 * from local JSON pointers such as `$defs` and draft-7 `definitions`. Resolved
 * top-level definition buckets are removed from the result.
 *
 * Circular references are detected and left as `$ref` to avoid infinite
 * recursion; in that case the referenced definition bucket is preserved so the
 * remaining local `$ref` pointers stay resolvable to a JSON Schema validator.
 *
 * Ported from kimi-code: packages/kosong/src/providers/kimi-schema.ts
 */
export const MAX_NORMALIZED_SCHEMA_NODES = 50_000;
export const MAX_NORMALIZED_SCHEMA_STRING_CHARS = 512 * 1024;

/** JSON path of the schema root, used to report repaired nodes. */
const SCHEMA_ROOT_PATH = '$';

/**
 * A Kimi-incompatible constraint the normalizer had to drop to keep a tool
 * schema usable. Kimi tool schemas declare a single `type` per node, so an
 * `enum`/`const` spanning several JSON types cannot be represented.
 *
 * Upstream kimi-code fails fast on such schemas because its own tools are
 * authored by the user. Provider tool schemas come from VS Code extensions and
 * MCP servers and cannot be fixed at the source, so the provider repairs them
 * instead of failing the whole request, and reports the repair to the caller.
 */
export interface SchemaRepair {
  /** JSON path of the repaired node, e.g. `$.properties.mode`. */
  readonly path: string;
  /** The unrepresentable keyword that was removed. */
  readonly dropped: 'enum' | 'const';
}

interface ResolveBudget {
  nodes: number;
  stringChars: number;
}

export function derefJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const visited = new Set<string>();
  const budget: ResolveBudget = { nodes: 0, stringChars: 0 };
  const result = resolveNode(schema, schema, visited, budget) as Record<string, unknown>;

  if (!hasUnresolvedDefinitionRef(result, '$defs')) {
    delete result['$defs'];
  }
  if (!hasUnresolvedDefinitionRef(result, 'definitions')) {
    delete result['definitions'];
  }
  return result;
}

type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';
type SchemaSlotKind = 'single' | 'array' | 'map' | 'schema-or-array';
type StructuralJsonSchemaType = Extract<JsonSchemaType, 'string' | 'object' | 'array'>;

interface ChildSchemaSlot {
  key: string;
  kind: SchemaSlotKind;
  parentType?: StructuralJsonSchemaType;
}

const TYPE_COMPLETION_SKIP_KEYS = new Set([
  '$ref',
  'allOf',
  'anyOf',
  'else',
  'if',
  'not',
  'oneOf',
  'then',
]);

const CHILD_SCHEMA_SLOTS: readonly ChildSchemaSlot[] = [
  { key: '$defs', kind: 'map' },
  { key: 'definitions', kind: 'map' },
  { key: 'dependencies', kind: 'map', parentType: 'object' },
  { key: 'dependentSchemas', kind: 'map', parentType: 'object' },
  { key: 'patternProperties', kind: 'map', parentType: 'object' },
  { key: 'properties', kind: 'map', parentType: 'object' },
  { key: 'additionalItems', kind: 'single', parentType: 'array' },
  { key: 'additionalProperties', kind: 'single', parentType: 'object' },
  { key: 'contains', kind: 'single', parentType: 'array' },
  { key: 'contentSchema', kind: 'single', parentType: 'string' },
  { key: 'else', kind: 'single' },
  { key: 'if', kind: 'single' },
  { key: 'not', kind: 'single' },
  { key: 'propertyNames', kind: 'single', parentType: 'object' },
  { key: 'then', kind: 'single' },
  { key: 'unevaluatedItems', kind: 'single', parentType: 'array' },
  { key: 'unevaluatedProperties', kind: 'single', parentType: 'object' },
  { key: 'allOf', kind: 'array' },
  { key: 'anyOf', kind: 'array' },
  { key: 'oneOf', kind: 'array' },
  { key: 'prefixItems', kind: 'array', parentType: 'array' },
  { key: 'items', kind: 'schema-or-array', parentType: 'array' },
];

const OBJECT_STRUCTURE_KEYS = new Set([
  ...childSchemaKeysForParentType('object'),
  'dependentRequired',
  'maxProperties',
  'minProperties',
  'required',
]);

const ARRAY_STRUCTURE_KEYS = new Set([
  ...childSchemaKeysForParentType('array'),
  'maxContains',
  'maxItems',
  'minContains',
  'minItems',
  'uniqueItems',
]);

const STRING_STRUCTURE_KEYS = new Set([
  ...childSchemaKeysForParentType('string'),
  'contentEncoding',
  'contentMediaType',
  'format',
  'maxLength',
  'minLength',
  'pattern',
]);

const NUMERIC_STRUCTURE_KEYS = new Set([
  'exclusiveMaximum',
  'exclusiveMinimum',
  'maximum',
  'minimum',
  'multipleOf',
]);

/**
 * Return a deep-cloned JSON Schema with missing `type` fields filled in for
 * Kimi tool compatibility.
 *
 * Moonshot's tool validator rejects some valid JSON Schema shapes when nested
 * property schemas omit `type` (for example enum-only MCP properties). This is
 * a provider-compatibility normalizer, not a complete JSON Schema compiler.
 */
export function normalizeKimiToolSchema(
  schema: Record<string, unknown>,
  onRepair?: (repair: SchemaRepair) => void,
): Record<string, unknown> {
  return ensureKimiPropertyTypes(derefJsonSchema(schema), onRepair);
}

function ensureKimiPropertyTypes(
  schema: Record<string, unknown>,
  onRepair?: (repair: SchemaRepair) => void,
): Record<string, unknown> {
  const normalized = cloneJsonValue(schema);
  if (!isRecord(normalized)) {
    throw new Error('JSON Schema root must normalize to an object.');
  }
  recurseSchema(normalized, SCHEMA_ROOT_PATH, onRepair);
  return normalized;
}

function hasUnresolvedDefinitionRef(node: unknown, bucketKey: string): boolean {
  if (Array.isArray(node)) {
    return node.some((child) => hasUnresolvedDefinitionRef(child, bucketKey));
  }
  if (typeof node === 'object' && node !== null) {
    const obj = node as Record<string, unknown>;
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith(`#/${bucketKey}/`)) {
      return true;
    }
    for (const [key, value] of Object.entries(obj)) {
      if (key === bucketKey) continue;
      if (hasUnresolvedDefinitionRef(value, bucketKey)) return true;
    }
    return false;
  }
  return false;
}

function resolveNode(
  node: unknown,
  root: Record<string, unknown>,
  visited: Set<string>,
  budget: ResolveBudget,
): unknown {
  consumeResolveBudget(node, budget);
  if (Array.isArray(node)) {
    return node.map((item) => resolveNode(item, root, visited, budget));
  }

  if (typeof node === 'object' && node !== null) {
    const obj = node as Record<string, unknown>;

    if (typeof obj['$ref'] === 'string') {
      const ref = obj['$ref'];
      if (isLocalJsonPointerRef(ref)) {
        if (visited.has(ref)) {
          return obj;
        }
        const resolvedRef = resolveLocalJsonPointer(root, ref);
        if (resolvedRef.found) {
          visited.add(ref);
          const resolved = resolveNode(resolvedRef.value, root, visited, budget);
          visited.delete(ref);
          if (typeof resolved === 'object' && resolved !== null && !Array.isArray(resolved)) {
            const merged: Record<string, unknown> = { ...(resolved as Record<string, unknown>) };
            for (const [key, value] of Object.entries(obj)) {
              if (key === '$ref') continue;
              merged[key] = resolveNode(value, root, visited, budget);
            }
            return merged;
          }
          return resolved;
        }
      }
      return obj;
    }

    const resolved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      resolved[key] = resolveNode(value, root, visited, budget);
    }

    return resolved;
  }

  return node;
}

function consumeResolveBudget(node: unknown, budget: ResolveBudget): void {
  budget.nodes++;
  if (typeof node === 'string') {
    budget.stringChars += node.length;
  } else if (isRecord(node)) {
    for (const key of Object.keys(node)) {
      budget.stringChars += key.length;
    }
  }
  if (
    budget.nodes > MAX_NORMALIZED_SCHEMA_NODES ||
    budget.stringChars > MAX_NORMALIZED_SCHEMA_STRING_CHARS
  ) {
    throw new Error(
      `Tool schema is too large after resolving references (limit: ${MAX_NORMALIZED_SCHEMA_NODES} nodes / ${MAX_NORMALIZED_SCHEMA_STRING_CHARS} string characters).`,
    );
  }
}

function isLocalJsonPointerRef(ref: string): boolean {
  return ref === '#' || ref.startsWith('#/');
}

function resolveLocalJsonPointer(
  root: Record<string, unknown>,
  ref: string,
): { found: true; value: unknown } | { found: false } {
  if (ref === '#') {
    return { found: true, value: root };
  }
  let current: unknown = root;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = unescapeJsonPointerPart(rawPart);
    if (isRecord(current)) {
      if (!hasOwn(current, part)) {
        return { found: false };
      }
      current = current[part];
    } else if (Array.isArray(current)) {
      const index = parseJsonPointerArrayIndex(part);
      if (index === null || index >= current.length) {
        return { found: false };
      }
      current = current[index];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

function unescapeJsonPointerPart(part: string): string {
  return part.replaceAll('~1', '/').replaceAll('~0', '~');
}

function parseJsonPointerArrayIndex(part: string): number | null {
  if (!/^(0|[1-9]\d*)$/.test(part)) {
    return null;
  }
  return Number(part);
}

function recurseSchema(
  node: unknown,
  path: string,
  onRepair?: (repair: SchemaRepair) => void,
): void {
  if (!isRecord(node)) return;
  visitChildSchemas(node, path, (child, childPath) => normalizeProperty(child, childPath, onRepair));
}

function visitChildSchemas(
  node: Record<string, unknown>,
  path: string,
  visit: (schema: unknown, path: string) => void,
): void {
  for (const { key, kind } of CHILD_SCHEMA_SLOTS) {
    const value = node[key];
    if (kind === 'single') {
      if (isRecord(value)) visit(value, `${path}.${key}`);
    } else if (kind === 'array') {
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}.${key}[${index}]`));
      }
    } else if (kind === 'map') {
      if (isRecord(value)) {
        for (const [name, item] of Object.entries(value)) {
          visit(item, `${path}.${key}.${name}`);
        }
      }
    } else if (kind === 'schema-or-array') {
      if (isRecord(value)) {
        visit(value, `${path}.${key}`);
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}.${key}[${index}]`));
      }
    }
  }
}

function childSchemaKeysForParentType(parentType: StructuralJsonSchemaType): string[] {
  return CHILD_SCHEMA_SLOTS.flatMap((slot) => {
    if (!('parentType' in slot) || slot.parentType !== parentType) return [];
    return [slot.key];
  });
}

function normalizeProperty(
  node: unknown,
  path: string,
  onRepair?: (repair: SchemaRepair) => void,
): void {
  if (!isRecord(node)) return;

  if (!hasOwn(node, 'type') && !hasAnyKey(node, TYPE_COMPLETION_SKIP_KEYS)) {
    const enumValues = node['enum'];
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      node['type'] = inferTypeFromKeyword(node, 'enum', enumValues, path, onRepair);
    } else if (hasOwn(node, 'const')) {
      node['type'] = inferTypeFromKeyword(node, 'const', [node['const']], path, onRepair);
    } else {
      node['type'] = inferTypeFromStructure(node);
    }
  } else if (!hasAnyKey(node, TYPE_COMPLETION_SKIP_KEYS) && typeof node['type'] === 'string') {
    const enumValues = node['enum'];
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      const inferred = tryInferTypeFromValues(enumValues);
      if (inferred === undefined) {
        dropUnrepresentableKeyword(node, 'enum', path, onRepair);
      } else if (node['type'] !== inferred) {
        node['type'] = inferred;
        removeIrrelevantStructureKeys(node, inferred);
      }
    } else if (hasOwn(node, 'const')) {
      const inferred = tryInferTypeFromValues([node['const']]);
      if (inferred === undefined) {
        dropUnrepresentableKeyword(node, 'const', path, onRepair);
      } else if (node['type'] !== inferred) {
        node['type'] = inferred;
        removeIrrelevantStructureKeys(node, inferred);
      }
    }
  }

  recurseSchema(node, path, onRepair);
}

/**
 * Type to declare for a node whose only type hint is an `enum`/`const`. When
 * the keyword spans several JSON types it is dropped and `string` is used, the
 * type every JSON scalar has a faithful textual spelling in.
 */
function inferTypeFromKeyword(
  node: Record<string, unknown>,
  keyword: 'enum' | 'const',
  values: unknown[],
  path: string,
  onRepair?: (repair: SchemaRepair) => void,
): JsonSchemaType {
  const inferred = tryInferTypeFromValues(values);
  if (inferred !== undefined) return inferred;
  dropUnrepresentableKeyword(node, keyword, path, onRepair);
  return inferTypeFromStructure(node);
}

function tryInferTypeFromValues(values: unknown[]): JsonSchemaType | undefined {
  try {
    return inferTypeFromValues(values);
  } catch {
    return undefined;
  }
}

function dropUnrepresentableKeyword(
  node: Record<string, unknown>,
  keyword: 'enum' | 'const',
  path: string,
  onRepair?: (repair: SchemaRepair) => void,
): void {
  delete node[keyword];
  onRepair?.({ path, dropped: keyword });
}

function removeIrrelevantStructureKeys(node: Record<string, unknown>, newType: JsonSchemaType): void {
  if (newType !== 'object') {
    for (const key of OBJECT_STRUCTURE_KEYS) delete node[key];
  }
  if (newType !== 'array') {
    for (const key of ARRAY_STRUCTURE_KEYS) delete node[key];
  }
}

function inferTypeFromStructure(schema: Record<string, unknown>): JsonSchemaType {
  if (hasAnyKey(schema, OBJECT_STRUCTURE_KEYS)) return 'object';
  if (hasAnyKey(schema, ARRAY_STRUCTURE_KEYS)) return 'array';
  if (hasAnyKey(schema, STRING_STRUCTURE_KEYS)) return 'string';
  if (hasAnyKey(schema, NUMERIC_STRUCTURE_KEYS)) return 'number';
  return 'string';
}

function inferTypeFromValues(values: unknown[]): JsonSchemaType {
  const inferred = new Set<JsonSchemaType>();
  for (const value of values) {
    const valueType = inferValueType(value);
    if (valueType === undefined) {
      throw new Error('Cannot infer JSON Schema type from non-JSON enum or const value.');
    }
    inferred.add(valueType);
  }
  const types = normalizeInferredTypes(inferred);
  if (types.length === 1) {
    const onlyType = types[0];
    if (onlyType === undefined) throw new Error('Cannot infer JSON Schema type from an empty enum.');
    return onlyType;
  }
  throw new Error('Mixed JSON Schema enum or const types are not supported by Kimi tool schemas.');
}

function inferValueType(value: unknown): JsonSchemaType | undefined {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string': return 'string';
    case 'number': return Number.isInteger(value) ? 'integer' : 'number';
    case 'boolean': return 'boolean';
    case 'object': return 'object';
    case 'bigint':
    case 'function':
    case 'symbol':
    case 'undefined':
      return undefined;
  }
  return undefined;
}

function normalizeInferredTypes(types: Set<JsonSchemaType>): JsonSchemaType[] {
  const normalized = new Set(types);
  if (normalized.has('number')) normalized.delete('integer');
  const order: JsonSchemaType[] = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
  return order.filter((t) => normalized.has(t));
}

// ── Utilities ──────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function hasAnyKey(obj: Record<string, unknown>, keys: Set<string>): boolean {
  for (const key of keys) {
    if (key in obj) return true;
  }
  return false;
}

function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  const cloned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    cloned[k] = cloneJsonValue(v);
  }
  return cloned;
}
