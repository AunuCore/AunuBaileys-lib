import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface CallRejectedEvent {
    from: string;
    callId: string;
    video: boolean;
    replied: boolean;
}
export type CallEventMap = {
    'call.rejected': CallRejectedEvent;
};
export declare class CallsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "calls";
    private unsubscribe;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    /**
     * Surface one inbound <call> stanza as the generic 'call' event:
     * each child element (offer, accept, reject, terminate, ...) is one
     * call-state transition carrying its recorded call-id. Children
     * without a call-id, and stanzas without a caller, are not events.
     */
    private handleCallNode;
    /** Build the reject stanza for a call offer. */
    buildRejectNode(fromJid: string, callId: string): BinaryNode;
    rejectCall(fromJid: string, callId: string): Promise<void>;
}
export interface AntiTeleGuardOptions {
    enabled?: boolean;
    rejectVideo?: boolean;
    autoReplyText?: string;
    cooldownMs?: number;
    now?: () => number;
    sendText?: (jid: string, text: string) => Promise<void>;
}
export declare class AntiTeleGuard implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "anti-tele-guard";
    private readonly calls;
    private readonly enabled;
    private readonly rejectVideo;
    private readonly autoReplyText;
    private readonly cooldownMs;
    private readonly now;
    private readonly sendText;
    private readonly lastReply;
    private unsubscribe;
    constructor(port: SessionPort, bus?: TypedBus<CallEventMap> | undefined, options?: AntiTeleGuardOptions);
    start(): void;
    dispose(): void;
    /** Test-visible: how many callers are currently inside a cooldown window. */
    get trackedCallers(): number;
    private handleCallNode;
}
//# sourceMappingURL=calls.d.ts.map