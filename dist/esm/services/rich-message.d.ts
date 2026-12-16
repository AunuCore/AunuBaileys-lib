import { type ContentInput, type MessageKeyInput } from './message-proto.js';
/** Bounded collections (invariant A): a caller-built primitive list gets an explicit cap, like every other collection in the tree. */
export declare const MAX_RICH_PRIMITIVES = 64;
/** HB-982 addendum 138: exported so the builder enforces the same table bounds at add time the compiler enforces at build time. */
export declare const MAX_TABLE_ROWS = 256;
export declare const MAX_TABLE_CELLS = 64;
export declare const MAX_SUGGESTIONS = 32;
/** Protocol message type for a message edit, from the same protocol type enum whose other values are recorded in message-proto.ts. */
export declare const RICH_EDIT_PROTOCOL_TYPE = 14;
export interface RichCitation {
    /** Inclusive start offset into the owning text primitive, in UTF-16 code units. */
    startIndex: number;
    /** Exclusive end offset into the owning text primitive; must be greater than startIndex and within the text. */
    endIndex: number;
    title?: string;
    url?: string;
}
export interface RichInlineEntity {
    /** Entity style name, for example a weight or emphasis marker understood by the caller. */
    type: string;
    /** Start offset into the owning text primitive, in UTF-16 code units. */
    offset: number;
    /** Span length in UTF-16 code units; the span must stay inside the text. */
    length: number;
}
export interface RichTextPrimitive {
    kind: 'text';
    text: string;
    citations?: RichCitation[];
    entities?: RichInlineEntity[];
}
export interface RichCodePrimitive {
    kind: 'code';
    code: string;
    language?: string;
}
export interface RichTablePrimitive {
    kind: 'table';
    rows: string[][];
}
export interface RichHtmlPrimitive {
    kind: 'html';
    html: string;
}
export interface RichImagePrimitive {
    kind: 'image';
    url: string;
    caption?: string;
}
export interface RichImageV2Primitive {
    kind: 'imageV2';
    url: string;
    caption?: string;
}
export interface RichHscrollItem {
    id: string;
    title: string;
}
export interface RichHscrollPrimitive {
    kind: 'hscroll';
    items: RichHscrollItem[];
}
export interface RichSource {
    title: string;
    url: string;
}
export interface RichSourcesPrimitive {
    kind: 'sources';
    sources: RichSource[];
}
export interface RichTipPrimitive {
    kind: 'tip';
    text: string;
}
export interface RichSuggestionsPrimitive {
    kind: 'suggestions';
    suggestions: string[];
}
export interface RichFooterPrimitive {
    kind: 'footer';
    text: string;
}
export interface RichFooterActionPrimitive {
    kind: 'footerAction';
    label: string;
    url?: string;
    actionId?: string;
}
/**
 * HB-1066 addendum 1: the 3P-widget primitive family —
 * a widget header, a calendar event list, a call to
 * action, and a toast, carried by a layout view model
 * inside the unified-response JSON payload (field 3
 * data). The recorded type names are
 * GenAI3PExtWidgetPrimitive with
 * GenAI3PExtWidgetStandardHeader,
 * GenAI3PExtCalendarEventList, GenAI3PExtWidgetCTA
 * (state PENDING, kind OTHER by default), and
 * GenAI3PExtWidgetToast facets, under
 * GenAISingleLayoutViewModel /
 * GenAIHScrollLayoutViewModel /
 * GenAIActionRowLayoutViewModel layouts.
 */
export interface RichWidgetHeaderPrimitive {
    kind: 'widgetHeader';
    title: string;
    subtitle?: string;
}
export interface RichWidgetCalendarEvent {
    title: string;
    startMs?: number;
    endMs?: number;
}
export interface RichWidgetCalendarPrimitive {
    kind: 'widgetCalendar';
    events: RichWidgetCalendarEvent[];
    /** Label of the calendar's call to action, when stated. */
    ctaLabel?: string;
}
export interface RichWidgetCtaPrimitive {
    kind: 'widgetCta';
    label: string;
    ctaKind?: string;
    state?: string;
}
export interface RichWidgetToastPrimitive {
    kind: 'widgetToast';
    text: string;
}
export type RichWidgetFacetPrimitive = RichWidgetHeaderPrimitive | RichWidgetCalendarPrimitive | RichWidgetCtaPrimitive | RichWidgetToastPrimitive;
export type RichWidgetLayout = 'single' | 'hscroll' | 'actionRow';
export interface RichWidgetLayoutPrimitive {
    kind: 'widgetLayout';
    layout: RichWidgetLayout;
    items: RichWidgetFacetPrimitive[];
}
export type RichPrimitive = RichWidgetFacetPrimitive | RichWidgetLayoutPrimitive | RichTextPrimitive | RichCodePrimitive | RichTablePrimitive | RichHtmlPrimitive | RichImagePrimitive | RichImageV2Primitive | RichHscrollPrimitive | RichSourcesPrimitive | RichTipPrimitive | RichSuggestionsPrimitive | RichFooterPrimitive | RichFooterActionPrimitive;
/** One primitive (or one facet of a text primitive) that was validated but has no recorded wire shape yet. */
export interface RichDeferred {
    /** Index of the owning primitive in the caller's list. */
    index: number;
    kind: string;
    reason: string;
}
export interface CompiledRichMessage {
    content: ContentInput;
    deferred: RichDeferred[];
}
export interface BuiltRichMessage extends CompiledRichMessage {
    protoBytes: Uint8Array;
}
export interface BuiltRichEdit extends CompiledRichMessage {
    protoBytes: Uint8Array;
    /** The validated target key the edit applies to. */
    key: MessageKeyInput;
}
export interface ParsedRichEdit {
    key: MessageKeyInput;
    content: ContentInput;
}
/**
 * Parse a unified-response JSON payload back into the
 * widget primitives it carries (HB-1066 addendum 1) —
 * the decode half of the widget encode, validating the
 * recorded type names and every facet at the boundary.
 */
export declare const parseRich3pWidgetData: (data: unknown) => RichPrimitive[];
/**
 * Validates the whole primitive list and compiles the encodable part.
 * Text primitives become the rich shape's text sub-messages in caller
 * order (first text is the primary sub-message, the rest follow it);
 * every other validated primitive is reported in `deferred`.
 */
export declare const compileRichMessage: (primitives: readonly RichPrimitive[]) => CompiledRichMessage;
/** Compiles and encodes through the shared message-proto encoder: the exact bytes a relay of the same content reproduces. */
export declare const buildRichMessage: (primitives: readonly RichPrimitive[]) => BuiltRichMessage;
/**
 * Wraps the compiled primitives as a pending edit of an already-sent
 * message: a protocol message carrying the target key, the edit type,
 * and the rebuilt rich message embedded whole. The caller sends it
 * after the original message, exactly like the other protocol shapes.
 */
export declare const buildRichEdit: (keyInput: MessageKeyInput, primitives: readonly RichPrimitive[]) => BuiltRichEdit;
/** Inverse of buildRichEdit: rejects anything that is not an edit protocol message carrying an embedded message. */
export declare const parseRichEdit: (bytes: Uint8Array) => ParsedRichEdit;
//# sourceMappingURL=rich-message.d.ts.map