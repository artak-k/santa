import { readFileSync } from 'fs';
import { join } from 'path';

/** A tiny reader for the subset of Prisma schema syntax this project uses. */
export interface SchemaField {
  name: string;
  type: string;
  optional: boolean;
  list: boolean;
  kind: 'scalar' | 'enum' | 'object';
  isId: boolean;
  isUnique: boolean;
  isUpdatedAt: boolean;
  default?: { kind: 'now' | 'uuid' | 'literal'; value?: string | number | boolean };
  relation?: { fields: string[]; references: string[] };
}
export interface SchemaModel {
  name: string;
  fields: SchemaField[];
  indexes: string[][];
}
export interface SchemaEnum {
  name: string;
  values: string[];
}

export function parseSchema(text = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8')) {
  const enums: SchemaEnum[] = [];
  const blocks = [...text.matchAll(/^(model|enum)\s+(\w+)\s*\{([\s\S]*?)^\}/gm)];
  for (const [, kind, name, body] of blocks) {
    if (kind === 'enum') {
      const values = body.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean);
      enums.push({ name, values });
    }
  }
  const enumNames = new Set(enums.map((e) => e.name));
  const modelNames = new Set(blocks.filter((b) => b[1] === 'model').map((b) => b[2]));
  const models: SchemaModel[] = [];

  for (const [, kind, name, body] of blocks) {
    if (kind !== 'model') continue;
    const fields: SchemaField[] = [];
    const indexes: string[][] = [];
    for (const raw of body.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      const idx = /^@@index\(\[([^\]]+)\]/.exec(line);
      if (idx) {
        indexes.push(idx[1].split(',').map((c) => c.trim()));
        continue;
      }
      if (line.startsWith('@@')) continue;
      const m = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(line);
      if (!m) continue;
      const [, fname, type, list, opt, attrs] = m;
      const f: SchemaField = {
        name: fname, type, optional: !!opt, list: !!list,
        kind: modelNames.has(type) ? 'object' : enumNames.has(type) ? 'enum' : 'scalar',
        isId: /@id\b/.test(attrs), isUnique: /@unique\b/.test(attrs), isUpdatedAt: /@updatedAt\b/.test(attrs),
      };
      const def = /@default\(((?:[^()]|\([^()]*\))*)\)/.exec(attrs)?.[1]?.trim();
      if (def !== undefined) {
        if (def === 'now()') f.default = { kind: 'now' };
        else if (def === 'uuid()') f.default = { kind: 'uuid' };
        else if (/^".*"$/.test(def)) f.default = { kind: 'literal', value: def.slice(1, -1) };
        else if (/^-?\d+(\.\d+)?$/.test(def)) f.default = { kind: 'literal', value: Number(def) };
        else if (def === 'true' || def === 'false') f.default = { kind: 'literal', value: def === 'true' };
        else f.default = { kind: 'literal', value: def }; // enum member
      }
      const rel = /@relation\(fields:\s*\[([^\]]+)\],\s*references:\s*\[([^\]]+)\]/.exec(attrs);
      if (rel) f.relation = { fields: rel[1].split(',').map((x) => x.trim()), references: rel[2].split(',').map((x) => x.trim()) };
      fields.push(f);
    }
    models.push({ name, fields, indexes });
  }
  return { models, enums };
}
