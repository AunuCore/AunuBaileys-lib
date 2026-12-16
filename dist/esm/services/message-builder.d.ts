import { type ContentInput, type InteractiveInput } from './message-proto.js';
import { type RichDeferred } from './rich-message.js';
/** The recorded builder version, surfaced so callers can pin behaviour. */
export declare const MESSAGE_BUILDER_VERSION = "4.7";
/** Bounded collections (invariant A): every caller-built list in this module has an explicit cap. */
export declare const MAX_BUILDER_BUTTONS = 32;
export declare const MAX_CAROUSEL_CARDS = 32;
/**
 * Minimal send port a builder needs: anything that can deliver one
 * content value to one chat. The messages service satisfies this
 * structurally; tests inject a recording fake.
 */
export interface BuilderSender {
    send: (chatJid: string, content: ContentInput, options?: {
        messageSecret?: Uint8Array;
        legacyInteractive?: boolean;
        mentionFormat?: 'pn' | 'lid' | 'keep';
    }) => Promise<unknown>;
}
/**
 * HB-1043 addendum 27: the default bound on one builder
 * send handoff — mirrors the relay port default
 * (DEFAULT_RELAY_TIMEOUT_MS in relay-extras.ts).
 */
export declare const BUILDER_SEND_TIMEOUT_MS = 30000;
/** Per-send options a builder's send() accepts. */
export interface BuilderSendOptions {
    /** Bound on the sender handoff in ms; expiry is a may-still-deliver timeout verdict. Default BUILDER_SEND_TIMEOUT_MS. */
    timeoutMs?: number;
}
export interface BuiltBuilderMessage {
    content: ContentInput;
    protoBytes: Uint8Array;
    deferred: RichDeferred[];
    /**
     * The message secret stamped into protoBytes, when the content
     * kind stamps one (HB-616 addendum 2). `send()` forwards exactly
     * this secret to the sender port, so the bytes that leave are the
     * bytes `build()` returned — a biz-required kind rebuilt per send
     * with a fresh secret made the returned protoBytes a message that
     * was never sent.
     */
    messageSecret?: Uint8Array;
}
/**
 * Fluent rich-response builder. Text primitives compile through the
 * rich primitive compiler; title/footer and the code/table/suggestion
 * primitives follow that compiler's deferred rule.
 */
export declare class AIRichBuilder {
    private readonly sender?;
    private readonly state;
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret: Uint8Array | undefined;
    constructor(sender?: BuilderSender | undefined);
    setTitle(title: string): this;
    setFooter(footer: string): this;
    private pushPrimitive;
    addText(text: string): this;
    addCode(language: string, code: string): this;
    addTable(rows: string[][]): this;
    addSuggest(suggestions: string[]): this;
    build(): BuiltBuilderMessage;
    send(jid: string, options?: BuilderSendOptions): Promise<unknown>;
}
/** A carousel-ready card: the compiled interactive input plus the facets deferred while compiling it. */
export interface BuilderCard {
    content: InteractiveInput;
    deferred: RichDeferred[];
    /** Recorded carousel rule: every card carries an image or video header. The URL is validated and reported here; the media facet itself is deferred on the wire (see the fragment). */
    imageUrl?: string;
}
/**
 * Fluent native-flow button builder, compiling to the interactive
 * card shape. Reply buttons follow the catalog vector pattern exactly
 * (name `cta`, paramsJson `{"id":...}`); URL buttons use `cta_url`
 * with `{"display_text","url","merchant_url"}` and copy buttons use
 * `cta_copy` with `{"display_text","id","copy_code"}` (D-1697-A).
 */
export declare class ButtonBuilder {
    private readonly sender?;
    private readonly state;
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret: Uint8Array | undefined;
    constructor(sender?: BuilderSender | undefined);
    setTitle(title: string): this;
    setBody(body: string): this;
    setFooter(footer: string): this;
    setImage(url: string): this;
    addReply(label: string, id: string): this;
    addUrl(label: string, url: string): this;
    addCopy(label: string, code: string): this;
    private pushAction;
    private compile;
    build(): BuiltBuilderMessage;
    /** Compiles this builder into one carousel card (see BuilderCard for the media rule). */
    toCard(): BuilderCard;
    send(jid: string, options?: BuilderSendOptions): Promise<unknown>;
}
/**
 * Fluent classic button builder, compiling to the legacy buttons
 * shape. That shape carries only body/footer/buttons, so the recorded
 * title, subtitle and thumbnail facets are deferred per facet.
 */
export declare class ButtonV2Builder {
    private readonly sender?;
    private readonly state;
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret: Uint8Array | undefined;
    constructor(sender?: BuilderSender | undefined);
    setTitle(title: string): this;
    setSubtitle(subtitle: string): this;
    setBody(body: string): this;
    setFooter(footer: string): this;
    setThumbnail(url: string): this;
    addButton(label: string, id: string): this;
    build(): BuiltBuilderMessage;
    send(jid: string, options?: BuilderSendOptions): Promise<unknown>;
}
/**
 * Fluent carousel builder, compiling to the interactive shape's
 * carousel field. Cards come from ButtonBuilder.toCard(); per the
 * recorded rule every card must carry an image (or video) header —
 * enforced here at builder level even though the media facet itself
 * is deferred on the wire.
 */
export declare class CarouselBuilder {
    private readonly sender?;
    private readonly state;
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret: Uint8Array | undefined;
    constructor(sender?: BuilderSender | undefined);
    setBody(body: string): this;
    setFooter(footer: string): this;
    addCard(cards: readonly BuilderCard[]): this;
    build(): BuiltBuilderMessage;
    send(jid: string, options?: BuilderSendOptions): Promise<unknown>;
}
/**
 * Recorded toolkit surface. Its one recorded helper generates a video
 * frame preview with an external media tool that is not part of this
 * tree and whose input/output shape is not recorded in the catalog —
 * DEFERRED: the helper refuses structurally instead of pretending.
 */
export declare const Toolkit: {
    getMp4Preview: (_input: unknown) => never;
};
/** The recorded builder namespace: one group object over the four builders plus the toolkit. */
export declare const MB: {
    AIRich: typeof AIRichBuilder;
    Button: typeof ButtonBuilder;
    ButtonV2: typeof ButtonV2Builder;
    Carousel: typeof CarouselBuilder;
    Toolkit: {
        getMp4Preview: (_input: unknown) => never;
    };
    VERSION: string;
};
//# sourceMappingURL=message-builder.d.ts.map