import { type ContentInput } from './message-proto.js';
import type { RichDeferred } from './rich-message.js';
import type { BuilderSender } from './message-builder.js';
/** Bounded collections (invariant A). */
export declare const MAX_RICH_MENU_BUTTONS = 32;
export declare const MAX_RICH_MENU_CARDS = 32;
export interface RichMenuHeader {
    disclaimer?: boolean;
    disclaimerText?: string;
    title?: string;
    /** Optional header image URL. Recorded by name only — no wire shape is recorded for it, so it is validated and reported deferred, never encoded. */
    imageUrl?: string;
}
export interface RichMenuBody {
    title: string;
    buttons: string[];
}
export interface RichMenuFooter {
    text: string;
    url: string;
}
/**
 * One in-menu carousel card entry. Only the facet's presence is
 * recorded — its field layout is not — so an entry is validated as a
 * record and reported deferred whole, never encoded.
 */
export type RichMenuCardSpec = Record<string, unknown>;
/** The recorded rich menu spec shape. */
export interface RichMenuSpec {
    header?: RichMenuHeader;
    body: RichMenuBody;
    footer?: RichMenuFooter;
    /** In-menu carousel cards. Recorded by name only; every entry is validated and reported deferred. */
    cards?: RichMenuCardSpec[];
}
export interface BuiltRichMenu {
    content: ContentInput;
    protoBytes: Uint8Array;
    deferred: RichDeferred[];
}
/** Validates the whole spec and compiles it into the interactive card shape. */
export declare const buildRichMenu: (specInput: RichMenuSpec) => BuiltRichMenu;
/** Fluent constructor over buildRichMenu, for callers that prefer assembling the spec step by step. */
export declare class RichMenuBuilder {
    private readonly sender?;
    private header?;
    private body?;
    private footer?;
    private cards?;
    constructor(sender?: BuilderSender | undefined);
    setHeader(header: RichMenuHeader): this;
    setBody(body: RichMenuBody): this;
    setFooter(footer: RichMenuFooter): this;
    setCards(cards: RichMenuCardSpec[]): this;
    build(): BuiltRichMenu;
    send(jid: string): Promise<unknown>;
}
/** One-call recorded surface shape: build a rich menu from a spec and deliver it through a sender port. */
export declare const sendRichMenu: (sender: BuilderSender, jid: string, spec: RichMenuSpec) => Promise<BuiltRichMenu>;
//# sourceMappingURL=rich-menu.d.ts.map