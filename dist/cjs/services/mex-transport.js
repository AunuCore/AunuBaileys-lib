"use strict";
// Mex transport primitive.
//
// The Mex wire shape is fully recorded by the shared iq helper
// (src/services/iq.ts, IqClient.queryMex): an iq stanza to the server
// in the 'w:mex' namespace whose <query> child carries a JSON
// { variables } body keyed by query_id, a <result> reply child holding
// a JSON envelope { data, errors? }, and the payload under
// data[dataPath]. This service is the public, generic form of that
// primitive: the caller supplies the variables, the query id and the
// data path recorded for their own operation. No query id or data path
// is invented here — operations whose ids are not recorded stay
// unsupported in their own families (see unsupported.ts).
Object.defineProperty(exports, "__esModule", { value: true });
exports.MexTransportService = void 0;
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
// HB-1004 addendum 376: a bare Array.isArray on a revoked
// variables Proxy throws a raw TypeError out of the public
// boundary — the guarded probe answers undefined so the
// caller takes the structured invalid-request verdict.
const probeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return undefined;
    }
};
class MexTransportService {
    name = 'mex-transport';
    iq;
    // HB-631 addendum 11: the send-only services carried no
    // dispose latch — a disposed service kept querying. The
    // latch refuses the public surface after dispose;
    // start() clears it (the chats shape).
    disposedFlag = false;
    // HB-631 addendum 32: dispose bumps the generation — a
    // query already in flight carries the generation it
    // started in, and its payload is refused when it settles
    // into a later generation instead of resolving as a
    // fresh result after a dispose/start cycle.
    generation = 0;
    constructor(port) {
        this.iq = new iq_js_1.IqClient(port);
    }
    start() {
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        this.generation += 1;
    }
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the mex transport service has been disposed', {});
        }
    }
    /**
     * Run one Mex query through the recorded transport shape and return
     * the payload at data[dataPath]. GraphQL errors, a non-JSON body and
     * a missing data path are structured errors from the shared helper,
     * never fabricated results.
     */
    async executeMexQuery(variables, queryId, dataPath) {
        this.assertLive();
        const generation = this.generation;
        if (!variables || typeof variables !== 'object' || probeIsArray(variables) !== false) {
            throw new errors_js_1.KernelError('service/invalid-request', 'executeMexQuery requires a variables object', {});
        }
        if (typeof queryId !== 'string' || queryId.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'executeMexQuery requires a non-empty query id', {});
        }
        if (typeof dataPath !== 'string' || dataPath.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'executeMexQuery requires a non-empty data path', {});
        }
        const payload = await this.iq.queryMex(variables, queryId, dataPath);
        // HB-631 addendum 32: the latch was only checked at
        // entry — a query that settled after dispose (or
        // after a dispose/start cycle moved the generation)
        // returned its stale payload as a live result. The
        // generation is re-judged before the payload leaves.
        this.assertLive();
        if (generation !== this.generation) {
            throw new errors_js_1.KernelError('service/disposed', 'the mex transport service has been disposed', {});
        }
        return payload;
    }
}
exports.MexTransportService = MexTransportService;
//# sourceMappingURL=mex-transport.js.map