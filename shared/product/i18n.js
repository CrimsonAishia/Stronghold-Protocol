// Product UI strings supplement upstream packs; installed language overlays still take precedence.

export const PRODUCT_UI_LANGS = Object.freeze(['en', 'ja', 'ko', 'zh-TW']);

export function productUiPath(lang) {
  return PRODUCT_UI_LANGS.includes(lang) ? `/i18n/product/${lang}.json` : null;
}

/** Preserve the upstream metadata and expose invalid entries to the strict checker. */
export function composeProductUiMessages(base, extra = {}) {
  const strings = Object.fromEntries(Object.entries(extra).filter(([key]) => !key.startsWith('_')));
  return { ...base, ...strings };
}
