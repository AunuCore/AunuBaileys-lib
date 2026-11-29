import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface NewsletterMetadata {
    id: string;
    name: string;
    description?: string;
    invite?: string;
    creationTime?: number;
    subscribers?: number;
    pictureDirectPath?: string;
    pictureId?: string;
    verification?: string;
    muteState?: string;
}
export interface NewsletterMessageRef {
    serverId?: string;
    id?: string;
    type?: string;
}
export declare const parseNewsletterMetadata: (raw: unknown) => NewsletterMetadata;
export declare class NewsletterService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "newsletter";
    private readonly iq;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    getNewsletterMetadata(jid: string): Promise<NewsletterMetadata>;
    createNewsletter(name: string, description?: string): Promise<NewsletterMetadata>;
    deleteNewsletter(jid: string): Promise<void>;
    private updateNewsletter;
    updateNewsletterName(jid: string, name: string): Promise<void>;
    updateNewsletterDescription(jid: string, description: string): Promise<void>;
    /** Picture updates carry the image bytes base64-encoded (wire fact). */
    updateNewsletterPicture(jid: string, imageBytes: Uint8Array): Promise<void>;
    removeNewsletterPicture(jid: string): Promise<void>;
    followNewsletter(jid: string): Promise<void>;
    unfollowNewsletter(jid: string): Promise<void>;
    muteNewsletter(jid: string): Promise<void>;
    unmuteNewsletter(jid: string): Promise<void>;
    reactToMessage(jid: string, messageId: string, reaction?: string): Promise<void>;
    fetchMessages(jid: string, count: number): Promise<NewsletterMessageRef[]>;
    getSubscribers(jid: string): Promise<{
        subscribers: number;
    }>;
}
//# sourceMappingURL=newsletter.d.ts.map