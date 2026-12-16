"use strict";
// USync protocols beyond status/contact (D-1741-B/C/D): business,
// sidelist and feature. The query-element shapes and parser outputs
// are the donor-recorded facts; parsing is defensive in this layer's
// style — a field is read only from the node the donor names, and an
// absent field stays absent instead of being fabricated.
//
// These builders/parsers are pure; ContactsService runs them over
// its recorded USync transport.
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseFeatureUser = exports.buildFeatureQueryElement = exports.USYNC_FEATURES = exports.parseSidelistUser = exports.buildSidelistDeleteUserElement = exports.buildSidelistQueryElement = exports.parseBusinessUser = exports.buildBusinessUserElement = exports.buildBusinessQueryElement = void 0;
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
/** Query element: <business> with <verified_name/> + <profile v='2'/>. */
const buildBusinessQueryElement = (profileVersion = '2') => ({
    tag: 'business',
    attrs: {},
    content: [
        { tag: 'verified_name', attrs: {} },
        { tag: 'profile', attrs: { v: profileVersion } }
    ]
});
exports.buildBusinessQueryElement = buildBusinessQueryElement;
/** User element: a <user> wrapping <business> with the recorded serial/tag children when present. */
const buildBusinessUserElement = (user) => {
    const businessChildren = [];
    if (user.verifiedNameSerial !== undefined) {
        businessChildren.push({ tag: 'verified_name', attrs: { serial: user.verifiedNameSerial } });
    }
    if (user.profileTag !== undefined) {
        businessChildren.push({ tag: 'profile', attrs: { tag: user.profileTag } });
    }
    return { tag: 'user', attrs: { jid: user.jid }, content: [{ tag: 'business', attrs: {}, content: businessChildren }] };
};
exports.buildBusinessUserElement = buildBusinessUserElement;
/** Parse one <user>'s <business> answer into the recorded result shape. */
const parseBusinessUser = (user) => {
    if (!user) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync business response carried no user node', {});
    }
    const business = (0, iq_js_1.childOf)(user, 'business');
    if (!business) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync business response carried no business node', {});
    }
    const verifiedNameNode = (0, iq_js_1.childOf)(business, 'verified_name');
    const profileNode = (0, iq_js_1.childOf)(business, 'profile');
    const info = {};
    const verifiedName = verifiedNameNode ? ((0, iq_js_1.textOf)(verifiedNameNode) ?? (0, iq_js_1.attrOf)(verifiedNameNode, 'name')) : undefined;
    if (verifiedName !== undefined && verifiedName.length > 0) {
        info.verifiedName = verifiedName;
    }
    const verifiedLevel = verifiedNameNode ? ((0, iq_js_1.attrOf)(verifiedNameNode, 'level') ?? (0, iq_js_1.attrOf)(business, 'verified_level')) : undefined;
    if (verifiedLevel !== undefined) {
        info.verifiedLevel = verifiedLevel;
    }
    const profileTag = profileNode ? (0, iq_js_1.attrOf)(profileNode, 'tag') : undefined;
    if (profileTag !== undefined) {
        info.profileTag = profileTag;
    }
    const pnJid = (0, iq_js_1.attrOf)(user, 'jid');
    if (pnJid !== undefined) {
        info.pnJid = pnJid;
    }
    return info;
};
exports.parseBusinessUser = parseBusinessUser;
/** Query element: <sidelist addressing_mode='lid'/> (LID addressing is the recorded default). */
const buildSidelistQueryElement = (lidAddressing = true) => ({
    tag: 'sidelist',
    attrs: lidAddressing ? { addressing_mode: 'lid' } : {}
});
exports.buildSidelistQueryElement = buildSidelistQueryElement;
/** User element for a sidelist deletion: a <user> wrapping <sidelist type='delete'/>. */
const buildSidelistDeleteUserElement = (jid) => ({
    tag: 'user',
    attrs: { jid },
    content: [{ tag: 'sidelist', attrs: { type: 'delete' } }]
});
exports.buildSidelistDeleteUserElement = buildSidelistDeleteUserElement;
/** Parse one <user>'s sidelist answer; both the `sidelist` and `side_list` tags are recorded. */
const parseSidelistUser = (user) => {
    if (!user) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync sidelist response carried no user node', {});
    }
    const node = (0, iq_js_1.childOf)(user, 'sidelist') ?? (0, iq_js_1.childOf)(user, 'side_list');
    if (!node) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync sidelist response carried no sidelist node', {});
    }
    const type = (0, iq_js_1.attrOf)(node, 'type');
    return { ...(type !== undefined ? { type } : {}) };
};
exports.parseSidelistUser = parseSidelistUser;
// ---- feature (D-1741-D) ------------------------------------------------------------
/** The recorded USync feature names, in donor order. */
exports.USYNC_FEATURES = [
    'document',
    'encrypt',
    'encrypt_blist',
    'encrypt_contact',
    'encrypt_group_gen2',
    'encrypt_image',
    'encrypt_location',
    'encrypt_url',
    'encrypt_v2',
    'voip',
    'multi_agent'
];
/** Query element: <feature> with one child element per recorded feature. */
const buildFeatureQueryElement = (features = exports.USYNC_FEATURES) => ({
    tag: 'feature',
    attrs: {},
    content: features.map((feature) => ({ tag: feature, attrs: {} }))
});
exports.buildFeatureQueryElement = buildFeatureQueryElement;
/** HB-982 addendum 128: feature children one parse examines (the sibling examined-budget shape). */
const MAX_FEATURE_EXAMINED = 8192;
/** HB-982 addendum 128: longest feature value / error text surfaced — a stated token, never a body. */
const MAX_FEATURE_TEXT_LENGTH = 256;
const RECORDED_FEATURE_TAGS = new Set(exports.USYNC_FEATURES);
/**
 * Parse one <user>'s <feature> answer into the recorded { feature: value } map (or the error shape).
 * HB-982 addendum 128: the walk ran over the raw content array
 * with no examined budget and no binding to the recorded feature
 * set — 20.000 arbitrary tags surfaced as features and a revoked
 * content proxy threw raw out of a parser contracted to
 * service/invalid-response. The walk runs through the guarded
 * child iterator under a budget, only recorded feature tags
 * surface (first copy wins), and values and error text take the
 * length cap.
 */
const parseFeatureUser = (user) => {
    if (!user) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync feature response carried no user node', {});
    }
    const featureNode = (0, iq_js_1.childOf)(user, 'feature');
    if (!featureNode) {
        throw new errors_js_1.KernelError('service/invalid-response', 'usync feature response carried no feature node', {});
    }
    const errorNode = (0, iq_js_1.childOf)(featureNode, 'error');
    if (errorNode) {
        const errorCode = (0, iq_js_1.attrOf)(errorNode, 'code');
        const errorText = (0, iq_js_1.textOf)(errorNode);
        return {
            features: {},
            ...(errorCode !== undefined && errorCode.length <= MAX_FEATURE_TEXT_LENGTH ? { errorCode } : {}),
            ...(errorText !== undefined && errorText.length <= MAX_FEATURE_TEXT_LENGTH ? { errorText } : {})
        };
    }
    const features = {};
    let examined = 0;
    for (const { tag, node: child } of (0, iq_js_1.iterateChildren)(featureNode)) {
        examined += 1;
        if (examined > MAX_FEATURE_EXAMINED) {
            break;
        }
        if (!RECORDED_FEATURE_TAGS.has(tag) || features[tag] !== undefined) {
            continue;
        }
        const value = (0, iq_js_1.attrOf)(child, 'value') ?? (0, iq_js_1.textOf)(child) ?? '';
        if (value.length > MAX_FEATURE_TEXT_LENGTH) {
            continue;
        }
        features[tag] = value;
    }
    return { features };
};
exports.parseFeatureUser = parseFeatureUser;
//# sourceMappingURL=usync-protocols.js.map