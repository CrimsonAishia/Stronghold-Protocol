// Global platform overlay hosts (directed invites + friends drawer).

import { Fragment, html } from '../ui/components.js';
import { getSocialService } from '../social/service.js';
import { FriendsDrawer } from '../ui/friendsDrawer.js';
import { InviteHost } from '../ui/inviteOverlay.js';

/** Mount platform invite overlay and friends drawer once near the app root. */
export function PlatformHosts({ onJoinRoom }) {
  return html`<${Fragment}><${InviteHost} /><${FriendsDrawer} service=${getSocialService()} onJoinRoom=${onJoinRoom} /><//>`;
}
