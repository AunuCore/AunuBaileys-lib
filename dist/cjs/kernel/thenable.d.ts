export declare const adoptThenable: <T>(result: T | PromiseLike<T>) => Promise<T>;
/**
 * Fire-and-forget settlement for a host result whose value nobody
 * awaits (unsubscribes, hooks, callbacks): the result itself and
 * whatever its `then()` returns are both settled and swallowed, so
 * neither can surface as an unhandled rejection. Plain
 * (non-thenable) results settle trivially.
 */
export declare const settleThenable: (result: unknown) => void;
/**
 * Judge a host ack whose false/null answer is a definitive
 * refusal (the HB-676 addendum 194 shape): a synchronous
 * false/null — or a thenable settling synchronously with
 * one — answers 'refused' at once, any other plain answer
 * is 'released', and a genuinely async ack answers
 * 'pending' and reports its verdict through onAsync exactly
 * once ('released', 'refused', or 'rejected'). The `then`
 * slot is read exactly once (addendum 81) and whatever
 * then() returns is settled, so no part of a foreign
 * thenable orphans a rejection. A throwing `then` getter
 * reads as released: the host call already returned, so
 * its effect landed (the HB-899 addendum 16 verdict).
 */
export type AckVerdict = 'released' | 'refused' | 'rejected';
export declare const judgeAck: (result: unknown, onAsync: (verdict: AckVerdict) => void) => AckVerdict | "pending";
//# sourceMappingURL=thenable.d.ts.map