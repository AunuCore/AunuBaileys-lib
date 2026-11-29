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
import * as engineModule from 'libsignal';
export const engine = engineModule;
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
installRedactedRendering(Object.getPrototypeOf(engine.SessionRecord.createEntry()), '<SessionEntry [redacted]>');
installRedactedRendering(engine.SessionRecord.prototype, '<SessionRecord [redacted]>');
//# sourceMappingURL=engine-api.js.map