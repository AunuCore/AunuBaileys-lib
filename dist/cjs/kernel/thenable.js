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
exports.settleThenable = exports.adoptThenable = void 0;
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
 */
const adoptThenable = (result) => new Promise((resolve, reject) => {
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
    let returned;
    try {
        returned = then.call(result, (value) => {
            // The fulfilment value may itself be a foreign
            // thenable; adopt it recursively so its then()
            // return is settled too instead of being
            // discarded by native resolution assimilation.
            void (0, exports.adoptThenable)(value).then(resolve, reject);
        }, (err) => reject(err));
    }
    catch (err) {
        reject(err);
        return;
    }
    settleReturned(returned);
});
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
        settleReturned(then.call(result, () => { }, () => { }));
    }
    catch {
        // Same reasoning as settleReturned: a throwing then
        // getter or then() is swallowed here because this
        // boundary owns no caller to report it to.
    }
};
exports.settleThenable = settleThenable;
//# sourceMappingURL=thenable.js.map