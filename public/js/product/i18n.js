import { checkTranslation } from '../../../shared/i18n.js';
import { productUiPath } from '../../../shared/product/i18n.js';

/** Loading an optional product supplement must not prevent the upstream language from loading. */
export async function loadProductUiMessages(lang, doFetch) {
  const url = productUiPath(lang);
  if (!url) return {};
  try {
    const response = await doFetch(url, { cache: 'no-cache' });
    if (!response?.ok) throw new Error('product language supplement unavailable');
    const json = await response.json();
    if (!json || Array.isArray(json) || typeof json !== 'object') throw new Error('invalid product language supplement');
    return Object.fromEntries(Object.entries(json).filter(([key, value]) => !key.startsWith('_')
      && typeof value === 'string' && value
      && checkTranslation(key.includes('::') ? key.slice(key.indexOf('::') + 2) : key, value).ok));
  } catch (error) {
    console.warn(`[i18n] ${url} unavailable (${error?.message || error}); using upstream strings`);
    return {};
  }
}
