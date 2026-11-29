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
//# sourceMappingURL=engine-api.js.map