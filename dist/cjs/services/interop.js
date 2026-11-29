"use strict";
// Interop identifier helpers (pure, local — no wire I/O).
//
// The interop JID string form is a recorded wire fact: the binary
// codec's INTEROP_JID form (spec/wire-codec.md section 9.4) carries
// user, device (uint16), integrator (uint16) and an optional server,
// and this tree's decoder materialises it as the string
// `<integrator>-<user>[:<device>]@<server>`, deriving the server as
// 'interop' when none is readable (see also the 'interop' domain entry
// in spec/protocol-strings-audit.md). Parsing that string form back is
// therefore deterministic and needs no protocol guesswork.
//
// The check is structural: it validates the recorded string shape and
// the uint16 ranges of the integrator and device fields. It does not
// claim the address is reachable or that an interop session exists —
// every other interop operation stays unsupported (see
// unsupported.ts), because no query id or payload shape for them is
// recorded.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createInteropHelpers = exports.isInteropJid = exports.parseInteropJid = exports.INTEROP_DEFAULT_SERVER = void 0;
const jid_js_1 = require("../kernel/codec/jid.js");
/** Server derived for an interop JID whose wire form carries none (wire fact). */
exports.INTEROP_DEFAULT_SERVER = 'interop';
const UINT16_MAX = 0xffff;
const parseUint16 = (text) => {
    if (!/^\d+$/.test(text)) {
        return undefined;
    }
    const value = Number(text);
    return Number.isSafeInteger(value) && value <= UINT16_MAX ? value : undefined;
};
/**
 * Parse the recorded interop JID string form. Returns undefined when
 * the value does not match it — a plain JID, a missing integrator
 * prefix, or an out-of-range integrator/device all land here.
 */
const parseInteropJid = (value) => {
    if (typeof value !== 'string' || value.length === 0) {
        return undefined;
    }
    const dash = value.indexOf('-');
    if (dash <= 0) {
        return undefined;
    }
    const integrator = parseUint16(value.slice(0, dash));
    if (integrator === undefined) {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value.slice(dash + 1));
    if (!parsed || parsed.user.length === 0) {
        return undefined;
    }
    if (parsed.device !== undefined && parsed.device > UINT16_MAX) {
        return undefined;
    }
    const out = { integrator, user: parsed.user, server: parsed.server };
    if (parsed.device !== undefined) {
        out.device = parsed.device;
    }
    return out;
};
exports.parseInteropJid = parseInteropJid;
/** True when the value matches the recorded interop JID string form. */
const isInteropJid = (value) => {
    return (0, exports.parseInteropJid)(value) !== undefined;
};
exports.isInteropJid = isInteropJid;
/** Build the interop helper surface (the implemented part of the interop family). */
const createInteropHelpers = () => {
    return { isInteropJid: exports.isInteropJid, parseInteropJid: exports.parseInteropJid };
};
exports.createInteropHelpers = createInteropHelpers;
//# sourceMappingURL=interop.js.map