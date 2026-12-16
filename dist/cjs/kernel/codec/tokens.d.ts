/** Control tags used by the codec. Values are wire constants. */
export declare const TAG: Readonly<{
    readonly LIST_EMPTY: 0;
    readonly DICTIONARY_0: 236;
    readonly DICTIONARY_1: 237;
    readonly DICTIONARY_2: 238;
    readonly DICTIONARY_3: 239;
    readonly INTEROP_JID: 245;
    readonly FB_JID: 246;
    readonly AD_JID: 247;
    readonly LIST_8: 248;
    readonly LIST_16: 249;
    readonly JID_PAIR: 250;
    readonly HEX_8: 251;
    readonly BINARY_8: 252;
    readonly BINARY_20: 253;
    readonly BINARY_32: 254;
    readonly NIBBLE_8: 255;
    readonly PACKED_MAX: 127;
}>;
/**
 * HB-1069: the trusted-contact token wire names (the tc-token
 * slice): the <tctoken> attach tag and the trusted_contact token
 * type the privacy issuance names. Both strings already ride the
 * dictionaries below; these consts name them for the services
 * that build the stanzas.
 */
/**
 * HB-1052 addendum 2 / HB-1082: the member-tag and
 * status-mention stanza meta wire names. The strings
 * ride the dictionaries below where recorded ('appdata',
 * 'meta' via literal encoding otherwise); these consts
 * name them for the services that build the stanzas, so
 * the send meta and the receive fan-out read one source.
 */
export declare const MEMBER_TAG_META_TAG = "meta";
export declare const MEMBER_TAG_REASON_ATTR = "tag_reason";
export declare const MEMBER_TAG_REASON_UPDATE = "user_update";
export declare const MEMBER_TAG_REASON_DELETE = "user_delete";
export declare const MEMBER_TAG_APPDATA_ATTR = "appdata";
export declare const MEMBER_TAG_APPDATA_VALUE = "member_tag";
export declare const STATUS_MENTION_META_TAG = "meta";
export declare const STATUS_MENTIONED_USERS_TAG = "mentioned_users";
export declare const STATUS_MENTION_ATTR = "is_status_mention";
export declare const GROUP_STATUS_MENTION_ATTR = "is_group_status_mention";
export declare const TC_TOKEN_WIRE_TAG = "tctoken";
export declare const TC_TOKEN_TYPE_TRUSTED_CONTACT = "trusted_contact";
export declare const TC_TOKEN_PRIVACY_XMLNS = "privacy";
/** Single-byte dictionary: the byte value is the array index. Index 0 is the empty string (never a valid token). */
export declare const SINGLE_TOKENS: readonly string[];
/** Double-byte dictionaries: encoded as a DICTIONARY_n tag byte followed by the index byte. */
export declare const DOUBLE_TOKENS: readonly (readonly string[])[];
/** One dictionary placement: which double-byte dictionary (absent for single-byte) and the index byte. */
export interface TokenLookupEntry {
    readonly dict?: number;
    readonly index: number;
}
/**
 * Lookup built from the dictionaries: string -> { dict?: number,
 * index: number }. A defensive copy (HB-988): a Map cannot be
 * frozen, so the export is a copy with copied entries and the
 * encoder reads the private map through `lookupToken` — writing
 * through the export cannot change the bytes encode emits.
 */
export declare const TOKEN_LOOKUP: ReadonlyMap<string, TokenLookupEntry>;
/** The encoder's read of the private lookup (HB-988); never the exported copy. */
export declare const lookupToken: (value: string) => TokenLookupEntry | undefined;
//# sourceMappingURL=tokens.d.ts.map