"use strict";
// Narrow local typings for the signal engine dependency.
//
// The installed engine package (see NOTICE) ships an incomplete
// declaration file: it omits the key-helper / curve / crypto surfaces
// this provider uses, and two of its declared shapes do not match the
// runtime (SessionCipher.encrypt returns a Buffer body, not a string;
// SessionRecord.serialize returns a JSON-shaped object, not bytes).
// Rather than widening to `any`, this module describes exactly the
// runtime surface we call — verified against the installed package —
// and every other module in this layer talks only to these types.
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.engine = void 0;
const engineModule = __importStar(require("libsignal"));
exports.engine = engineModule;
// HB-338 (facet): the engine logs whole session entries with its own
// console calls when a session closes or opens ("Closing session:",
// "Opening session:", "Removing old closed session:") on ordinary
// decrypt / bundle paths. A session entry carries the root key, the
// ephemeral private key and every chain key, and Node's util.inspect
// ignores the entry's legacy inspect() method, so those log lines
// print the full key material to the host's stdout. The engine
// package must not be edited, so the least invasive fix lives here,
// at the load boundary: install a redacting custom-inspect and
// toJSON on the session entry and session record prototypes. The
// engine's behaviour and log calls are untouched — only the
// rendering of these two classes changes, to a label with no key
// material. (The alternative, muting the global console around every
// decrypt, would also swallow the host's own logging and race with
// concurrent callers, so it was rejected.)
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
const installRedactedRendering = (prototype, label) => {
    Object.defineProperty(prototype, INSPECT_CUSTOM, {
        configurable: true,
        writable: true,
        value: () => label
    });
    Object.defineProperty(prototype, 'toJSON', {
        configurable: true,
        writable: true,
        value: () => label
    });
};
installRedactedRendering(Object.getPrototypeOf(exports.engine.SessionRecord.createEntry()), '<SessionEntry [redacted]>');
installRedactedRendering(exports.engine.SessionRecord.prototype, '<SessionRecord [redacted]>');
//# sourceMappingURL=engine-api.js.map