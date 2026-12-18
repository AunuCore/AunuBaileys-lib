"use strict";
// Service event names, payload shapes, and the client configuration
// surface for the v3 layer. Types and constants only — nothing here
// holds state or performs I/O.
//
// Event names are generic dotted concept names carried over from the
// inventory (37 typed events) plus the two untyped ones the inventory
// records alongside them ('interop' and 'session.watchdog').
//
// Real events that live outside this 39-name map, each declared in the
// map of the bus that carries it: the messages service's own events
// ('messages.retry-not-found', 'messages.dead-letter',
// 'messages.receipt-failed', 'messages.distribution-failed',
// 'messages.lock-watchdog' in MessagesEventMap), the call guard's
// 'call.rejected' (CallEventMap), and the client facade's events
// ('connection', 'close', 'pairingState', 'qr', 'pairingCode', 'creds',
// 'prekeys.upload' in ClientEventMap). The ClientEventBridge forwards
// the client lifecycle facts that do have a name here
// ('connection.update', 'creds.update').
Object.defineProperty(exports, "__esModule", { value: true });
exports.EXCLUDED_CONFIG_OPTIONS = exports.SERVICE_EVENT_NAMES = void 0;
// HB-988 add. 2: frozen — `as const` is type-level only, and the
// diagnostics recorder reads this list live at attach time, so one
// host splice of the export silently dropped an event from every
// later recorder in the process.
exports.SERVICE_EVENT_NAMES = Object.freeze([
    'connection.update',
    'creds.update',
    'messaging-history.set',
    'messaging-history.status',
    'chats.upsert',
    'chats.update',
    'chats.delete',
    'lid-mapping.update',
    'presence.update',
    'contacts.upsert',
    'contacts.update',
    'messages.upsert',
    'messages.update',
    'messages.delete',
    'messages.media-update',
    'messages.reaction',
    'messages.decrypt-failure',
    'messages.unrecoverable',
    'messages.meta-ai',
    'message-receipt.update',
    'groups.upsert',
    'groups.update',
    'group-participants.update',
    'group.join-request',
    'group.member-tag.update',
    'blocklist.set',
    'blocklist.update',
    'call',
    'labels.edit',
    'labels.association',
    'newsletter.reaction',
    'newsletter.view',
    'newsletter-participants.update',
    'newsletter-settings.update',
    'newsletter.status',
    'message-capping.update',
    'reachout-timelock.update',
    'broadcast-lists.upsert',
    'broadcast-lists.delete',
    'chats.lock',
    'settings.update',
    'interop',
    'session.watchdog'
]);
/** Options deliberately NOT carried into v3, each with its reason. */
// HB-988 addendum 8: the exported table and its entries
// are frozen — a host could append a fake exclusion or
// rewrite a reason, and the export then promised a
// config surface the runtime never judged.
exports.EXCLUDED_CONFIG_OPTIONS = Object.freeze([
    Object.freeze({
        name: 'mobile',
        reason: 'the mobile API mode exists in the old type surface but the runtime rejects it; v3 does not carry dead options'
    }),
    Object.freeze({
        name: 'forkCompatHelpers',
        reason: 'fork-compatibility helper exports are not part of the v3 surface'
    })
]);
//# sourceMappingURL=events-config.js.map