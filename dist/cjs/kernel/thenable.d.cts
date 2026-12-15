export declare const adoptThenable: <T>(result: T | PromiseLike<T>) => Promise<T>;
/**
 * Fire-and-forget settlement for a host result whose value nobody
 * awaits (unsubscribes, hooks, callbacks): the result itself and
 * whatever its `then()` returns are both settled and swallowed, so
 * neither can surface as an unhandled rejection. Plain
 * (non-thenable) results settle trivially.
 */
export declare const settleThenable: (result: unknown) => void;
//# sourceMappingURL=thenable.d.ts.map