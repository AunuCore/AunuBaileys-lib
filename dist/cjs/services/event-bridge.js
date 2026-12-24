"use strict";
// Client-to-service event bridge.
//
// The client facade owns its own bus (ClientEventMap: 'connection',
// 'close', 'pairingState', 'qr', 'pairingCode', 'creds',
// 'prekeys.upload'), while the domain services announce on the service
// bus (ServiceEventMap). This bridge is the composition point between
// the two: it forwards the client lifecycle facts that have a declared
// service event — connection state and credential saves — and nothing
// else. Pairing challenges (qr / pairingCode / pairingState) have no
// service-map counterpart and stay client-bus only.
//
// The bridge holds no state beyond its subscriptions; dispose()
// removes every one of them, so a disposed bridge forwards nothing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ClientEventBridge = void 0;
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
/** The client events this bridge forwards, in subscription order. */
const BRIDGED_EVENTS = ['connection', 'close', 'creds'];
// HB-1004 addendum 269: Array.isArray and instanceof throw
// on a revoked proxy — the shape probes and the subscribe
// catch below escaped raw instead of taking the
// structured refusal they exist to produce, and a revoked
// callable unsubscribe passed typeof and was committed as
// a live handle dispose() could never release.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return true;
    }
};
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// fix2391/fix2392 (HB-975 addendum 117 / HB-899 addendum
// 23): a lawful bus, slot or unsubscribe handle carrying a
// definitive refusal field — acknowledged === false, or a
// non-empty error/errors field — beside its lawful
// material declared itself failed, yet was accepted, bound
// or committed (the batch 3.1.4 judgement). Only those
// definitive fields judge; an empty error
// (undefined/null/false/''/0/[]) states nothing, and a
// throwing getter proves nothing.
const hasDefinitiveFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return false;
    }
};
class ClientEventBridge {
    clientBus;
    name = 'event-bridge';
    /** Live unsubscribe handles by client event, committed atomically by start(). */
    subs = new Map();
    /** True only while start() has committed; handlers of a retained (leaked) subscription stay inert while false. */
    active = false;
    /** Handles whose async release ack has not settled yet (fix1923). */
    pendingReleases = new Set();
    /**
     * The service-bus emit snapshot bound once at construction
     * (HB-676 addendum 98): handlers used to read a fresh `emit`
     * off the host bus per event, so a flipping or throwing emit
     * getter — or an emit that itself threw — escaped the bridge
     * handler raw, and an async host emit orphaned its
     * rejection. Every forward now goes through this snapshot
     * with the same isolation the messages service applies at
     * its busEmit sites: a synchronous throw loses the event
     * only, and whatever the emit returns is settled.
     */
    serviceEmit;
    constructor(clientBus, serviceBus) {
        this.clientBus = clientBus;
        // HB-832: refuse missing buses at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError on the first subscription.
        // HB-889 addendum 2: the slot reads are pinned under a
        // guard — a throwing on/emit getter used to escape
        // construction raw.
        if (!clientBus || typeof clientBus !== 'object' || isArrayValue(clientBus)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a client bus with on()', {});
        }
        let onSlot;
        try {
            onSlot = clientBus.on;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge client bus on could not be read', {});
        }
        if (!isLiveFunction(onSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a client bus with on()', {});
        }
        // fix2391: the client bus and its on slot take the
        // definitive judgement before anything subscribes.
        if (hasDefinitiveFields(clientBus) || hasDefinitiveFields(onSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge client bus carried a definitive refusal field', {});
        }
        if (!serviceBus || typeof serviceBus !== 'object' || isArrayValue(serviceBus)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a service bus with emit()', {});
        }
        let emitSlot;
        try {
            emitSlot = serviceBus.emit;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge service bus emit could not be read', {});
        }
        if (!isLiveFunction(emitSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a service bus with emit()', {});
        }
        // fix2391: the service bus and its emit slot take
        // the same judgement before the slot is bound.
        if (hasDefinitiveFields(serviceBus) || hasDefinitiveFields(emitSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge service bus carried a definitive refusal field', {});
        }
        // HB-775 addendum 35 (fix1973): a bind that throws
        // escaped construction raw; it takes the structured
        // refusal the sibling services already give.
        try {
            this.serviceEmit = emitSlot.bind(serviceBus);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge service bus emit could not be bound', {});
        }
    }
    /** Forward one service event through the bound snapshot, isolated (HB-676 addendum 98). */
    forward(event, payload) {
        try {
            (0, thenable_js_1.settleThenable)(this.serviceEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only; the
            // client handler behind the forward must never see
            // the host's throw.
        }
    }
    /** Subscribe one client event through a pinned, guarded read of the bus slot. */
    subscribe(event, handler) {
        let onSlot;
        try {
            onSlot = this.clientBus.on;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge client bus on could not be read', {});
        }
        if (!isLiveFunction(onSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a client bus with on()', {});
        }
        let off;
        try {
            off = onSlot.call(this.clientBus, event, handler);
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge client bus on() threw when subscribing', {});
        }
        // HB-899 addendum 8: a non-function handle stored verbatim
        // left dispose() unable to release the subscription, so
        // the next start() stacked a second one. Refuse it
        // before the handle is committed.
        // fix2392: a handle carrying a definitive refusal
        // field declared the subscription failed — it takes
        // the same refusal as an unlawful handle, before
        // the handle is committed.
        if (!isLiveFunction(off) || hasDefinitiveFields(off)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge client bus on must return an unsubscribe function', {});
        }
        return off;
    }
    /** Run one unsubscribe in isolation; true when it released. */
    release(off) {
        if (this.pendingReleases.has(off)) {
            return false;
        }
        let returned;
        try {
            returned = off();
        }
        catch {
            // Teardown never surfaces an unsubscribe failure; the
            // caller keeps the handle for a later retry.
            return false;
        }
        // HB-676 addendum 194 (fix1923): a false/null ack is the
        // bus's definitive "not released" verdict — discarding
        // it dropped the handle and a restart stacked a second
        // subscription over the leaked one, forwarding every
        // event twice. It keeps the handle like a throw; a
        // void ack stays lawful. An async ack is judged on
        // settlement: the handle is retained until the ack
        // proves it is not false/null, then dropped from the
        // registry if it still sits there.
        const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
            this.pendingReleases.delete(off);
            if (asyncVerdict === 'released') {
                for (const [event, handle] of this.subs) {
                    if (handle === off) {
                        this.subs.delete(event);
                    }
                }
            }
        });
        if (verdict === 'pending') {
            this.pendingReleases.add(off);
            return false;
        }
        return verdict === 'released';
    }
    start() {
        if (this.active) {
            return;
        }
        // fix1923: a release ack still in flight has not yet
        // proved the old subscription is gone (or refused) —
        // reusing it could revive a released handler and
        // subscribing fresh could stack over a refused one.
        // Refuse until the ack settles; a settled refusal
        // reuses the retained handle below.
        if (this.pendingReleases.size > 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge previous subscription release has not settled', {});
        }
        // HB-889 addendum 2: subscribe into locals and commit
        // only when every subscription exists — handles used to
        // be pushed one by one under an offs-length guard, so a
        // subscribe that threw midway left the half-started
        // bridge reading as started and a retry returned
        // normally with forwarding dead forever. On failure the
        // locals roll back (a rollback handle that itself fails
        // to release is retained, inert, for the next attempt)
        // and a retry starts from the retained state, reusing
        // any subscription a failed dispose could not release
        // instead of stacking a duplicate on top of it.
        const pending = new Map();
        try {
            if (!this.subs.has('connection')) {
                pending.set('connection', this.subscribe('connection', (payload) => {
                    if (!this.active) {
                        return;
                    }
                    // HB-676 addendum 98: the payload reads sit
                    // inside the isolation too — a hostile
                    // payload getter must not escape the
                    // handler any more than a throwing emit.
                    try {
                        // HB-1004 addendum 269: pin each fact
                        // to ONE read — state/reason were read
                        // twice, so a flipping payload getter
                        // forwarded contradictory facts
                        // ({connection:'closed', isOnline:true}).
                        const state = payload.state;
                        const reason = payload.reason;
                        this.forward('connection.update', {
                            connection: state,
                            ...(state === 'open' ? { isOnline: true } : {}),
                            ...(reason !== undefined ? { reason } : {})
                        });
                    }
                    catch {
                        // The forward is isolated; nothing behind
                        // it in this handler can be lost.
                    }
                }));
            }
            if (!this.subs.has('close')) {
                pending.set('close', this.subscribe('close', (payload) => {
                    if (!this.active) {
                        return;
                    }
                    try {
                        // HB-1004 addendum 269: one pinned
                        // read, as on the connection forward.
                        const reason = payload.reason;
                        this.forward('connection.update', {
                            connection: 'closed',
                            isOnline: false,
                            ...(reason !== undefined ? { reason } : {})
                        });
                    }
                    catch {
                        // Isolated like the connection forward.
                    }
                }));
            }
            if (!this.subs.has('creds')) {
                pending.set('creds', this.subscribe('creds', () => {
                    if (!this.active) {
                        return;
                    }
                    // The client event fires only after the creds write has
                    // succeeded; the service payload names no changed fields
                    // because the client event does not diff them either.
                    this.forward('creds.update', {});
                }));
            }
        }
        catch (error) {
            for (const [event, off] of pending) {
                if (!this.release(off)) {
                    this.subs.set(event, off);
                }
            }
            throw error;
        }
        for (const [event, off] of pending) {
            this.subs.set(event, off);
        }
        this.active = true;
    }
    dispose() {
        // HB-889 addendum 2: forwarding stops first, so even a
        // subscription whose unsubscribe fails cannot forward
        // out of a disposed bridge. Each handle is then
        // released in isolation — one off() that throws used to
        // abort the loop and leak every subscription behind it.
        // A failed handle gets one bounded retry pass in this
        // same teardown (a transient throw releases there);
        // a handle that still fails stays recorded so the next
        // dispose() (or start()) retries it instead of losing
        // it (the HB-899 addendum 4 shape).
        this.active = false;
        for (let pass = 0; pass < 2 && this.subs.size > 0; pass += 1) {
            let released = 0;
            for (const [event, off] of [...this.subs]) {
                if (this.release(off)) {
                    this.subs.delete(event);
                    released += 1;
                }
            }
            if (released === 0) {
                break;
            }
        }
    }
}
exports.ClientEventBridge = ClientEventBridge;
//# sourceMappingURL=event-bridge.js.map