/**
 * Product-level configuration for the web client.
 * Kept separate from shared sanitizer/audio constants so product UI options are centralized.
 */
export const PRODUCT_CONFIG = Object.freeze({
  /** Setting dialog only shows Chinese and Japanese voice dubs per asset distribution plan. */
  settingsVoiceLangs: Object.freeze(['cn', 'jp']),
});
