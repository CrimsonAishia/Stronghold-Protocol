// Shared by the checker and test fixtures, with the same composition order as the browser.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { composeProductUiMessages, productUiPath } from '../shared/product/i18n.js';

export function readProductUiMessages(root, lang, base) {
  const rel = productUiPath(lang);
  if (!rel) return base;
  const file = path.join(root, 'public', rel.slice(1));
  if (!existsSync(file)) return base;
  const extra = JSON.parse(readFileSync(file, 'utf8'));
  if (!extra || Array.isArray(extra) || typeof extra !== 'object') throw new Error(`Invalid product language supplement: ${file}`);
  return composeProductUiMessages(base, extra);
}

/** Keep template updates in the supplement when this checkout ships one. */
export function writeProductUiTemplate(root, lang, { msgids, fill, template }) {
  const rel = productUiPath(lang);
  if (!rel) return null;
  const file = path.join(root, 'public', rel.slice(1));
  if (!existsSync(file)) return null;
  const base = JSON.parse(readFileSync(path.join(root, 'public/i18n', `${lang}.json`), 'utf8'));
  const extra = JSON.parse(readFileSync(file, 'utf8'));
  const productMsgids = msgids.filter((key) => !Object.hasOwn(base, key));
  const result = template(lang, { existing: extra, msgids: productMsgids, fill });
  delete result.json._meta;
  writeFileSync(file, JSON.stringify(result.json, null, 2) + '\n');
  return { where: `public${rel}`, count: productMsgids.length, added: result.added, kept: result.kept };
}
