// Product recent-room list: at most three keys, including the test-room mark.
import { html } from '../ui/components.js';
import { TestMark } from '../ui/testConsole.js';
import { ROOM_CODE_LEN } from '../../../shared/constants.js';
import { t } from '../../../shared/i18n.js';

export function RecentAllianceKeys({ recent, marks, onCode }) {
  const shown = Array.isArray(recent) ? recent.slice(0, 3) : [];
  return html`<span class="ally-recent join-foot">
    ${shown.length ? html`<span class="t-lo">${t('最近的同盟')}</span>
      ${shown.map((code) => html`<button key=${code} type="button" class="code-chip num" title=${t('填入密钥（不会直接加入）')}
        onClick=${() => onCode(code)}>${code}${Array.isArray(marks) && marks.includes(code) ? html` <${TestMark} />` : null}</button>`)}`
      : html`<span class="t-dim">${t('向同伴索取 {ROOM_CODE_LEN} 位同盟密钥，或直接打开邀请链接', { ROOM_CODE_LEN })}</span>`}
  </span>`;
}
