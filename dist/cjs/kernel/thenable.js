"use strict";
// Adoption of foreign thenables at host-injection boundaries
// (HB-676 addenda 53-73).
//
// Native promise assimilation (`await`, Promise.resolve, Promise.race,
// Promise.all) calls a thenable's `then()` and discards whatever that
// call returns. A host thenable whose `then()` hands back a rejected
// promise therefore orphans that rejection as an unhandled rejection,
// even when the thenable itself fulfils and the operation succeeds.
// The helpers below call `then()` directly and settle its return
// value as well, so no part of a foreign thenable can orphan a
// rejection at an awaited or fire-and-forget boundary.
Object.defineProperty(exports, "__esModule", { value: true });
exports.judgeAck = exports.settleThenable = exports.adoptThenable = void 0;
/**
 * HB-676 addendum 81: read a value's `then` exactly once into
 * a local. Testing thenability and then reading `.then`
 * again to call it let a flipping getter hand back a
 * function first and a non-function second, and the call
 * rejected with a raw TypeError native assimilation would
 * never produce. A throwing getter still throws here —
 * each caller decides whether that throw rejects (adoption)
 * or is swallowed (fire-and-forget settlement).
 */
const readThen = (value) => {
    if (value === null ||
        (typeof value !== 'object' && typeof value !== 'function')) {
        return undefined;
    }
    const then = value.then;
    return typeof then === 'function' ? then : undefined;
};
/**
 * Settle whatever a foreign `then()` returned, recursively: a
 * returned thenable is settled with a swallow handler, and its own
 * `then()` return is settled the same way. A thenable returning
 * itself stops the recursion instead of looping.
 */
const MAX_SETTLE_DEPTH = 64;
const settleReturned = (returned, depth = 0, seen = new Set()) => {
    try {
        // A native promise settles by attaching the swallow
        // handler once: its then() hands back a fresh promise
        // every call, so recursing into that return value
        // never terminates. The promise returned by the
        // swallow handlers fulfils by construction, so
        // nothing is left to orphan.
        if (returned instanceof Promise) {
            void returned.then(undefined, () => { });
            return;
        }
        const then = readThen(returned);
        if (then === undefined) {
            return;
        }
        const next = then.call(returned, () => { }, () => { });
        // A foreign thenable can hand back a fresh thenable
        // on every call (or cycle between two), so the
        // recursion is bounded by identity and depth —
        // past the bound the chain is abandoned rather
        // than spun forever.
        if (next !== returned &&
            depth < MAX_SETTLE_DEPTH &&
            (typeof next !== 'object' || next === null || !seen.has(next))) {
            if (typeof returned === 'object' && returned !== null) {
                seen.add(returned);
            }
            settleReturned(next, depth + 1, seen);
        }
    }
    catch {
        // A then getter or then() that throws while being
        // settled has nothing left to orphan: the throw
        // itself is the settlement signal and it is
        // swallowed here by design (HB-676 addendum 81).
    }
};
/**
 * Adopt a host result (plain value or foreign thenable) into a
 * native promise. The adopted promise fulfils and rejects exactly
 * as the host result does — rejection reasons pass through
 * untouched — while whatever the thenable's `then()` returns is
 * settled and swallowed instead of orphaning. A `then` getter or
 * `then()` call that throws rejects the adopted promise, matching
 * native assimilation.
 *
 * HB-676 addendum 116: the fulfilment recursion is bounded by
 * identity and depth, like settleReturned. A thenable that
 * fulfils with itself synchronously recursed until the stack
 * gave out (a raw RangeError as the rejection reason), and the
 * microtask variant re-adopted itself forever, starving every
 * timer in the process. A cycle — or a chain past the cap —
 * rejects with a TypeError, the same verdict native promise
 * resolution gives a self-resolution cycle. Only the first
 * callback counts, as with native settlement: a thenable
 * calling fulfilment twice used to re-run the adoption (and
 * the inner thenable's then()) for a promise already settled.
 */
const MAX_ADOPT_DEPTH = 64;
const adoptInner = (result, seen, depth) => new Promise((resolve, reject) => {
    if (result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        seen.has(result)) {
        reject(new TypeError('thenable adoption cycle detected'));
        return;
    }
    if (depth > MAX_ADOPT_DEPTH) {
        reject(new TypeError('thenable adoption chain exceeded the depth cap'));
        return;
    }
    // HB-676 addendum 81: the single readThen local is
    // both the thenability verdict and the callable —
    // a second `.then` read at call time could flip to
    // a non-function and reject with a raw TypeError.
    let then;
    try {
        then = readThen(result);
    }
    catch (err) {
        reject(err);
        return;
    }
    if (then === undefined) {
        resolve(result);
        return;
    }
    if (typeof result === 'object' || typeof result === 'function') {
        seen.add(result);
    }
    let callbackFired = false;
    let returned;
    try {
        returned = then.call(result, (value) => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            // The fulfilment value may itself be a foreign
            // thenable; adopt it recursively so its then()
            // return is settled too instead of being
            // discarded by native resolution assimilation.
            void adoptInner(value, seen, depth + 1).then(resolve, reject);
        }, (err) => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            reject(err);
        });
    }
    catch (err) {
        // HB-676 addendum 154: native promise semantics
        // lock in at the first callback — a thenable
        // that fulfils and then throws has fulfilled,
        // and the throw is discarded. The bare reject
        // here won the race against the adoption
        // microtask and reported a successful host
        // result as a failure. Only a throw before any
        // callback fired is a rejection.
        if (!callbackFired) {
            reject(err);
            return;
        }
    }
    settleReturned(returned);
});
const adoptThenable = (result) => adoptInner(result, new Set(), 0);
exports.adoptThenable = adoptThenable;
/**
 * Fire-and-forget settlement for a host result whose value nobody
 * awaits (unsubscribes, hooks, callbacks): the result itself and
 * whatever its `then()` returns are both settled and swallowed, so
 * neither can surface as an unhandled rejection. Plain
 * (non-thenable) results settle trivially.
 */
const settleThenable = (result) => {
    try {
        // HB-676 addendum 81: the thenability read itself
        // sits inside the try — a throwing `then` getter
        // used to escape raw from a helper whose whole
        // contract is to swallow.
        const then = readThen(result);
        if (then === undefined) {
            return;
        }
        settleReturned(then.call(result, (value) => {
            // HB-676 addendum 116 (same site): the
            // fulfilment value is settled too — a
            // thenable fulfilling with a rejected
            // promise orphaned that rejection,
            // because nobody ever attached a handler
            // to the value. settleReturned carries
            // the cycle/depth bounds, so a
            // self-fulfilling thenable cannot spin
            // here either.
            settleReturned(value);
        }, () => { }));
    }
    catch {
        // Same reasoning as settleReturned: a throwing then
        // getter or then() is swallowed here because this
        // boundary owns no caller to report it to.
    }
};
exports.settleThenable = settleThenable;
// fix1992 (HB-676 addendum 206): only a void or plain-object
// ack is a release. A primitive or array answer (0, '', 'ERR',
// true, NaN, []) is the same definitive refusal false/null
// already were — every unsubscribe consumer of judgeAck
// (notifications, groups, event-bridge) used to drop its
// handle over a handler that never detached.
// fix2113 (HB-676 addendum 246): a record ack carrying a
// definitive refusal field — acknowledged === false, or a
// non-empty error field — is that same refusal, not a
// release: unsubscribe consumers dropped their handle over
// a handler that never detached and a restart stacked a
// second handler over the leaked one. Only the definitive
// fields are judged; no per-dialect count is guessed. A
// throwing field getter proves nothing either way and
// reads as released, like the throwing then getter below.
const isRefusedAckValue = (value) => {
    if (value === undefined) {
        return false;
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return true;
    }
    try {
        if (Array.isArray(value)) {
            return true;
        }
    }
    catch {
        return true;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return false;
    }
};
const judgeAck = (result, onAsync) => {
    if (isRefusedAckValue(result)) {
        return 'refused';
    }
    let then;
    try {
        then = readThen(result);
    }
    catch {
        return 'released';
    }
    if (then === undefined) {
        return 'released';
    }
    let syncVerdict;
    let callbackFired = false;
    let settledSync = false;
    let returned;
    try {
        returned = then.call(result, (value) => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            settleReturned(value);
            const verdict = isRefusedAckValue(value) ? 'refused' : 'released';
            if (!settledSync) {
                syncVerdict = verdict;
            }
            else {
                onAsync(verdict);
            }
        }, () => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            if (!settledSync) {
                syncVerdict = 'rejected';
            }
            else {
                onAsync('rejected');
            }
        });
    }
    catch {
        if (!callbackFired) {
            return 'rejected';
        }
    }
    settleReturned(returned);
    settledSync = true;
    return syncVerdict ?? 'pending';
};
exports.judgeAck = judgeAck;
//# sourceMappingURL=thenable.js.map