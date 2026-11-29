"use strict";
// Pluggable persistence contract for the signal layer.
//
// The provider keeps no state of its own beyond an identity-bootstrap
// memo: identity material, pre-keys, 1:1 sessions, peer trust records
// and group sender-key states all live behind this interface, so a
// host can back the provider with memory, disk, or a database without
// the provider noticing. Session records are stored as an opaque
// serialized string produced by the engine — the store never needs to
// understand their contents.
Object.defineProperty(exports, "__esModule", { value: true });
//# sourceMappingURL=signal-store.js.map