"use strict";
// Newsletter (channel) domain service.
//
// Most channel operations ride the Mex transport with recorded query
// ids and data paths (wire facts); reactions and message fetches are
// plain stanzas in the 'newsletter' namespace. Metadata answers arrive
// in one of two shapes — the create shape (name/description nested
// under thread_metadata) or a flat shape — and both are normalised
// here; a payload matching neither is a structured error.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NewsletterService = exports.parseNewsletterMetadata = void 0;
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
/** Recorded Mex query ids for the channel operations (wire facts). */
const QUERY_IDS = {
    create: '8823471724422422',
    updateMetadata: '24250201037901610',
    metadata: '6563316087068696',
    subscribers: '9783111038412085',
    follow: '24404358912487870',
    unfollow: '9767147403369991',
    mute: '29766401636284406',
    unmute: '9864994326891137',
    delete: '30062808666639665'
};
/** Recorded Mex data paths for the channel operations (wire facts). */
const DATA_PATHS = {
    create: 'xwa2_newsletter_create',
    update: 'xwa2_newsletter_update',
    metadata: 'xwa2_newsletter',
    subscribers: 'xwa2_newsletter_subscribers',
    follow: 'xwa2_newsletter_join_v2',
    unfollow: 'xwa2_newsletter_leave_v2',
    mute: 'xwa2_newsletter_mute_v2',
    unmute: 'xwa2_newsletter_unmute_v2',
    delete: 'xwa2_newsletter_delete_v2'
};
const isRecord = (value) => {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
};
const stringField = (record, key) => {
    const value = record[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
};
const nestedText = (record, key) => {
    const nested = record[key];
    if (isRecord(nested)) {
        return stringField(nested, 'text');
    }
    return typeof nested === 'string' ? nested : undefined;
};
const parseNewsletterMetadata = (raw) => {
    if (!isRecord(raw)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload was not an object', {});
    }
    const thread = isRecord(raw.thread_metadata) ? raw.thread_metadata : undefined;
    const viewer = isRecord(raw.viewer_metadata) ? raw.viewer_metadata : undefined;
    const id = stringField(raw, 'id') ?? (thread ? stringField(raw, 'id') : undefined);
    if (!id) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried no id', {});
    }
    const picture = thread && isRecord(thread.picture) ? thread.picture : isRecord(raw.picture) ? raw.picture : undefined;
    const subscribersRaw = thread ? thread.subscribers_count : raw.subscribers;
    const creationRaw = thread ? thread.creation_time : raw.creation_time;
    const metadata = {
        id,
        name: (thread ? nestedText(thread, 'name') : stringField(raw, 'name')) ?? ''
    };
    const description = thread ? nestedText(thread, 'description') : stringField(raw, 'description');
    if (description !== undefined) {
        metadata.description = description;
    }
    const invite = thread ? stringField(thread, 'invite') : stringField(raw, 'invite');
    if (invite !== undefined) {
        metadata.invite = invite;
    }
    if (creationRaw !== undefined) {
        metadata.creationTime = (0, iq_js_1.sanitizeInt)(creationRaw, 0);
    }
    if (subscribersRaw !== undefined) {
        metadata.subscribers = (0, iq_js_1.sanitizeInt)(subscribersRaw, 0);
    }
    if (picture) {
        const directPath = stringField(picture, 'direct_path') ?? stringField(picture, 'directPath');
        if (directPath !== undefined) {
            metadata.pictureDirectPath = directPath;
        }
        const pictureId = stringField(picture, 'id');
        if (pictureId !== undefined) {
            metadata.pictureId = pictureId;
        }
    }
    const verification = thread ? stringField(thread, 'verification') : stringField(raw, 'verification');
    if (verification !== undefined) {
        metadata.verification = verification;
    }
    const muteState = viewer ? stringField(viewer, 'mute') : stringField(raw, 'mute_state');
    if (muteState !== undefined) {
        metadata.muteState = muteState;
    }
    return metadata;
};
exports.parseNewsletterMetadata = parseNewsletterMetadata;
class NewsletterService {
    port;
    bus;
    name = 'newsletter';
    iq;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    async getNewsletterMetadata(jid) {
        const raw = await this.iq.queryMex({
            fetch_creation_time: true,
            fetch_full_image: true,
            fetch_viewer_metadata: true,
            input: { key: jid, type: 'JID' }
        }, QUERY_IDS.metadata, DATA_PATHS.metadata);
        return (0, exports.parseNewsletterMetadata)(raw);
    }
    async createNewsletter(name, description) {
        const raw = await this.iq.queryMex({ input: { name, description: description ?? null } }, QUERY_IDS.create, DATA_PATHS.create);
        const metadata = (0, exports.parseNewsletterMetadata)(raw);
        this.bus?.emit('newsletter.status', { jid: metadata.id, status: 'created' });
        return metadata;
    }
    async deleteNewsletter(jid) {
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.delete, DATA_PATHS.delete);
        this.bus?.emit('newsletter.status', { jid, status: 'deleted' });
    }
    async updateNewsletter(jid, updates) {
        await this.iq.queryMex({ newsletter_id: jid, updates: { ...updates, settings: null } }, QUERY_IDS.updateMetadata, DATA_PATHS.update);
        // Picture updates carry base64 image bytes on the wire; the
        // event reports that the picture changed, never the bytes.
        const settings = { ...updates };
        if ('picture' in settings) {
            settings['picture'] = typeof settings['picture'] === 'string' && settings['picture'].length === 0 ? 'removed' : 'updated';
        }
        this.bus?.emit('newsletter-settings.update', { jid, settings });
    }
    async updateNewsletterName(jid, name) {
        return this.updateNewsletter(jid, { name });
    }
    async updateNewsletterDescription(jid, description) {
        return this.updateNewsletter(jid, { description });
    }
    /** Picture updates carry the image bytes base64-encoded (wire fact). */
    async updateNewsletterPicture(jid, imageBytes) {
        if (!(imageBytes instanceof Uint8Array) || imageBytes.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletterPicture requires non-empty image bytes', {});
        }
        return this.updateNewsletter(jid, { picture: Buffer.from(imageBytes).toString('base64') });
    }
    async removeNewsletterPicture(jid) {
        return this.updateNewsletter(jid, { picture: '' });
    }
    async followNewsletter(jid) {
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.follow, DATA_PATHS.follow);
        this.bus?.emit('newsletter-participants.update', { jid, action: 'follow' });
    }
    async unfollowNewsletter(jid) {
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unfollow, DATA_PATHS.unfollow);
        this.bus?.emit('newsletter-participants.update', { jid, action: 'unfollow' });
    }
    async muteNewsletter(jid) {
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.mute, DATA_PATHS.mute);
    }
    async unmuteNewsletter(jid) {
        await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.unmute, DATA_PATHS.unmute);
    }
    async reactToMessage(jid, messageId, reaction) {
        const result = await this.port.query({
            tag: 'message',
            attrs: {
                to: jid,
                type: 'reaction',
                server_id: messageId,
                ...(reaction ? {} : { edit: '7' })
            },
            content: [{ tag: 'reaction', attrs: reaction ? { code: reaction } : {} }]
        });
        // The reaction is a <message> stanza, not an iq, so the iq
        // shape check does not apply — but the server's error reply
        // must not be mistaken for success. assertIqOk is the same
        // error validation without demanding an iq tag.
        (0, iq_js_1.assertIqOk)(result, 'newsletter:reaction');
        this.bus?.emit('newsletter.reaction', {
            jid,
            messageId,
            ...(reaction ? { reaction } : {})
        });
    }
    async fetchMessages(jid, count) {
        const result = await this.iq.queryIq({
            to: jid,
            xmlns: 'newsletter',
            type: 'get',
            child: { tag: 'message_updates', attrs: { count: String((0, iq_js_1.sanitizeLimit)(count, 50, 500)) } }
        });
        const updates = (0, iq_js_1.childOf)(result, 'message_updates');
        if (!updates) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter fetch response carried no message_updates node', {});
        }
        const refs = (0, iq_js_1.childrenNamed)(updates, 'message').map((entry) => {
            const ref = {};
            const serverId = (0, iq_js_1.attrOf)(entry, 'server_id');
            if (serverId !== undefined) {
                ref.serverId = serverId;
            }
            const id = (0, iq_js_1.attrOf)(entry, 'id');
            if (id !== undefined) {
                ref.id = id;
            }
            const type = (0, iq_js_1.attrOf)(entry, 'type');
            if (type !== undefined) {
                ref.type = type;
            }
            return ref;
        });
        this.bus?.emit('newsletter.view', { jid, count: refs.length });
        return refs;
    }
    async getSubscribers(jid) {
        const raw = await this.iq.queryMex({ newsletter_id: jid }, QUERY_IDS.subscribers, DATA_PATHS.subscribers);
        if (!isRecord(raw) || raw.subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribers payload carried no count', {});
        }
        return { subscribers: (0, iq_js_1.sanitizeInt)(raw.subscribers, 0) };
    }
}
exports.NewsletterService = NewsletterService;
//# sourceMappingURL=newsletter.js.map