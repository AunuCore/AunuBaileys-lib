"use strict";
// Public surface of the v3 kernel (codename package — local, unreleased).
//
// Layers: kernel/codec (L1 binary node codec), kernel/transport (L0),
// kernel/session (L2 Noise + credentials + pairing), signal (L3 provider
// boundary), identity (L4), bus (typed internal events), store (bounded
// collections), services (L5 host). See spec/ for the specifications each
// layer is implemented from.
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
exports.convertLegacyAuthState = exports.applyMigration = exports.BlackBoxRecorder = exports.BLACKBOX_REDACTED = exports.BLACKBOX_MAX_ENTRIES = exports.BLACKBOX_MAX_BYTES = exports.fetchLatestWaWebVersion = exports.fetchLatestWaVersion = exports.fetchLatestBaileysVersion = exports.createConnectVersionResolver = exports.createClient = exports.composeClientPayload = exports.WA_WEB_SW_URL = exports.WA_VERSION_SOURCE_URL = exports.BUNDLED_WA_VERSION = exports.encodeNode = exports.decodeNode = exports.services = exports.ServiceHost = exports.BoundedMap = exports.resolveOutboundAddress = exports.PN_ONLY_CONTENT_KINDS = exports.IdentityMap = exports.classifyAddress = exports.UnconnectedSignalProvider = exports.parsePeerId = exports.InMemorySignalStore = exports.EngineSignalProvider = exports.TypedBus = exports.session = exports.transport = exports.codec = exports.TransportError = exports.SignalError = exports.SessionError = exports.KernelError = exports.ConfigError = exports.CodecError = void 0;
var errors_js_1 = require("./kernel/errors.js");
Object.defineProperty(exports, "CodecError", { enumerable: true, get: function () { return errors_js_1.CodecError; } });
Object.defineProperty(exports, "ConfigError", { enumerable: true, get: function () { return errors_js_1.ConfigError; } });
Object.defineProperty(exports, "KernelError", { enumerable: true, get: function () { return errors_js_1.KernelError; } });
Object.defineProperty(exports, "SessionError", { enumerable: true, get: function () { return errors_js_1.SessionError; } });
Object.defineProperty(exports, "SignalError", { enumerable: true, get: function () { return errors_js_1.SignalError; } });
Object.defineProperty(exports, "TransportError", { enumerable: true, get: function () { return errors_js_1.TransportError; } });
exports.codec = __importStar(require("./kernel/codec/index.js"));
exports.transport = __importStar(require("./kernel/transport/index.js"));
exports.session = __importStar(require("./kernel/session/index.js"));
var index_js_1 = require("./bus/index.js");
Object.defineProperty(exports, "TypedBus", { enumerable: true, get: function () { return index_js_1.TypedBus; } });
var index_js_2 = require("./signal/index.js");
Object.defineProperty(exports, "EngineSignalProvider", { enumerable: true, get: function () { return index_js_2.EngineSignalProvider; } });
Object.defineProperty(exports, "InMemorySignalStore", { enumerable: true, get: function () { return index_js_2.InMemorySignalStore; } });
Object.defineProperty(exports, "parsePeerId", { enumerable: true, get: function () { return index_js_2.parsePeerId; } });
Object.defineProperty(exports, "UnconnectedSignalProvider", { enumerable: true, get: function () { return index_js_2.UnconnectedSignalProvider; } });
var index_js_3 = require("./identity/index.js");
Object.defineProperty(exports, "classifyAddress", { enumerable: true, get: function () { return index_js_3.classifyAddress; } });
Object.defineProperty(exports, "IdentityMap", { enumerable: true, get: function () { return index_js_3.IdentityMap; } });
Object.defineProperty(exports, "PN_ONLY_CONTENT_KINDS", { enumerable: true, get: function () { return index_js_3.PN_ONLY_CONTENT_KINDS; } });
Object.defineProperty(exports, "resolveOutboundAddress", { enumerable: true, get: function () { return index_js_3.resolveOutboundAddress; } });
var index_js_4 = require("./store/index.js");
Object.defineProperty(exports, "BoundedMap", { enumerable: true, get: function () { return index_js_4.BoundedMap; } });
var index_js_5 = require("./services/index.js");
Object.defineProperty(exports, "ServiceHost", { enumerable: true, get: function () { return index_js_5.ServiceHost; } });
exports.services = __importStar(require("./services/index.js"));
// Convenience flat exports for the most-used codec entry points.
var index_js_6 = require("./kernel/codec/index.js");
Object.defineProperty(exports, "decodeNode", { enumerable: true, get: function () { return index_js_6.decodeNode; } });
Object.defineProperty(exports, "encodeNode", { enumerable: true, get: function () { return index_js_6.encodeNode; } });
// Client facade (L2/L3 composition): createClient plus its public types.
var index_js_7 = require("./client/index.js");
Object.defineProperty(exports, "BUNDLED_WA_VERSION", { enumerable: true, get: function () { return index_js_7.BUNDLED_WA_VERSION; } });
Object.defineProperty(exports, "WA_VERSION_SOURCE_URL", { enumerable: true, get: function () { return index_js_7.WA_VERSION_SOURCE_URL; } });
Object.defineProperty(exports, "WA_WEB_SW_URL", { enumerable: true, get: function () { return index_js_7.WA_WEB_SW_URL; } });
Object.defineProperty(exports, "composeClientPayload", { enumerable: true, get: function () { return index_js_7.composeClientPayload; } });
Object.defineProperty(exports, "createClient", { enumerable: true, get: function () { return index_js_7.createClient; } });
Object.defineProperty(exports, "createConnectVersionResolver", { enumerable: true, get: function () { return index_js_7.createConnectVersionResolver; } });
Object.defineProperty(exports, "fetchLatestBaileysVersion", { enumerable: true, get: function () { return index_js_7.fetchLatestBaileysVersion; } });
Object.defineProperty(exports, "fetchLatestWaVersion", { enumerable: true, get: function () { return index_js_7.fetchLatestWaVersion; } });
Object.defineProperty(exports, "fetchLatestWaWebVersion", { enumerable: true, get: function () { return index_js_7.fetchLatestWaWebVersion; } });
// Diagnostics (flight recorder): bounded, redacted session diagnostics.
var index_js_8 = require("./diagnostics/index.js");
Object.defineProperty(exports, "BLACKBOX_MAX_BYTES", { enumerable: true, get: function () { return index_js_8.BLACKBOX_MAX_BYTES; } });
Object.defineProperty(exports, "BLACKBOX_MAX_ENTRIES", { enumerable: true, get: function () { return index_js_8.BLACKBOX_MAX_ENTRIES; } });
Object.defineProperty(exports, "BLACKBOX_REDACTED", { enumerable: true, get: function () { return index_js_8.BLACKBOX_REDACTED; } });
Object.defineProperty(exports, "BlackBoxRecorder", { enumerable: true, get: function () { return index_js_8.BlackBoxRecorder; } });
// Migration: legacy auth-state conversion into the v3 store formats.
var index_js_9 = require("./migration/index.js");
Object.defineProperty(exports, "applyMigration", { enumerable: true, get: function () { return index_js_9.applyMigration; } });
Object.defineProperty(exports, "convertLegacyAuthState", { enumerable: true, get: function () { return index_js_9.convertLegacyAuthState; } });
//# sourceMappingURL=index.js.map