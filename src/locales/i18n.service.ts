import { Inject, Injectable, Optional } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';

export const LOCALES_DIR = 'LOCALES_DIR';

type Tree = { [k: string]: string | Tree };

export function interpolate(template: string, params: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
}

/** All bot copy comes from locales/<locale>.json. Handlers never hardcode user-facing text. */
@Injectable()
export class I18nService {
  private readonly cache = new Map<string, Tree>();

  private readonly dir: string;

  constructor(@Optional() @Inject(LOCALES_DIR) dir?: string) {
    this.dir = dir ?? join(process.cwd(), 'locales');
  }

  private load(locale: string): Tree {
    let tree = this.cache.get(locale);
    if (!tree) {
      tree = JSON.parse(readFileSync(join(this.dir, `${locale}.json`), 'utf8')) as Tree;
      this.cache.set(locale, tree);
    }
    return tree;
  }

  t(key: string, params: Record<string, string | number> = {}, locale = 'hy'): string {
    let node: string | Tree | undefined = this.load(locale);
    for (const part of key.split('.')) {
      node = typeof node === 'object' ? node[part] : undefined;
    }
    if (typeof node !== 'string') throw new Error(`Missing locale key: ${locale}:${key}`);
    return interpolate(node, params);
  }
}
