import type { ContentInput, MessageKeyInput } from './message-proto.js';
/** The one reason shared by every constructor in this family: recorded verbatim in the catalog fragment. */
export declare const MODERN_CONSTRUCTOR_DEFERRED_REASON = "wire shape not recorded in recon-1481 (family D-1481-D); encoding would require inventing wire fields";
/** Bounded collections (invariant A): every caller-built list in this module carries the same explicit cap as the other content builders. */
export declare const MAX_MODERN_LIST_ENTRIES = 64;
export type ModernConstructorKind = 'question' | 'comment' | 'poll-add-option' | 'event-invite' | 'scheduled-call' | 'status-mention' | 'question-answer' | 'addYours' | 'audience' | 'metadata';
export interface DeferredModernConstructor {
    kind: ModernConstructorKind;
    status: 'deferred';
    reason: string;
}
/** Every deferred constructor in this family, one entry per constructor — never lumped into a single family-wide entry. */
export declare const listDeferredModernConstructors: () => DeferredModernConstructor[];
export declare const isDeferredModernConstructor: (kind: string) => boolean;
export interface QuestionInput {
    text: string;
    options?: string[];
}
export interface CommentInput {
    text: string;
    targetId?: string;
}
export interface PollAddOptionInput {
    pollKey: MessageKeyInput;
    options: string[];
}
export interface EventInviteInput {
    eventName: string;
    invitees?: string[];
}
export interface ScheduledCallInput {
    startTime: number;
    mode?: 'create' | 'edit';
    callId?: string;
    title?: string;
}
export interface StatusMentionInput {
    /** Key of the status message being sent (the notice names it). */
    statusKey: MessageKeyInput;
    /** Mentioned user or group addresses (1..64, deduplicated). */
    mentions: string[];
    /** True when the notice targets a group (group status mention). */
    group?: boolean;
}
/** The allocated status-mention build (HB-1082): the notice content to send each mentioned target, and the validated mention list the status relay's mentioned-users meta carries. */
export interface StatusMentionBuild {
    content: ContentInput;
    mentions: string[];
}
export interface QuestionAnswerInput {
    answer: string;
}
export interface StatusAddYoursInput {
    prompt: string;
}
export interface StatusAudienceInput {
    participants: string[];
}
export interface StatusMetadataInput {
    entries: Record<string, string>;
}
export declare const buildQuestionMessage: (input: QuestionInput) => never;
export declare const buildCommentMessage: (input: CommentInput) => never;
export declare const buildPollAddOptionMessage: (input: PollAddOptionInput) => never;
export declare const buildEventInviteMessage: (input: EventInviteInput) => never;
export declare const buildScheduledCallMessage: (input: ScheduledCallInput) => never;
export declare const buildStatusMentionMessage: (input: StatusMentionInput) => StatusMentionBuild;
export declare const buildStatusQuestionAnswerMessage: (input: QuestionAnswerInput) => never;
export declare const buildStatusAddYoursMessage: (input: StatusAddYoursInput) => never;
export declare const buildStatusAudienceMetadata: (input: StatusAudienceInput) => never;
export declare const buildStatusMetadata: (input: StatusMetadataInput) => never;
//# sourceMappingURL=modern-constructors.d.ts.map