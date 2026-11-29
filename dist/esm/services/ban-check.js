// Ban status checker (spec/catalog-fragments/p2-builder.md, entry B).
//
// Recorded behaviour, in full: a caller can ask for the ban status of
// a phone number, and the answer comes from an EXTERNAL API — it is
// explicitly not an official confirmation of an account's status. The
// external API's endpoint, request format and response format are NOT
// recorded anywhere in this tree, so this module does not invent them:
//
//   - number normalisation and validation are implemented here, at
//     the boundary, with structured errors;
//   - the actual query runs through a provider port the caller
//     injects (this tree's own contract, like every other port here);
//   - without a provider, a check refuses structurally with
//     `service/ban-check-no-provider` — the surface stays DEFERRED
//     until the external API's facts are recorded.
//
// Provider failures and malformed provider answers are wrapped in
// structured errors; nothing here throws a raw TypeError and nothing
// touches the network by itself.
import { KernelError } from '../kernel/errors.js';
const fail = (code, message, context) => {
    throw new KernelError(`service/${code}`, message, context);
};
/** E.164-style bounds for a bare phone number: 7..15 digits. */
export const MIN_BAN_CHECK_DIGITS = 7;
export const MAX_BAN_CHECK_DIGITS = 15;
/**
 * Normalises a caller-supplied number to bare digits: strips a leading
 * `+`, spaces, dashes and parentheses, and accepts a JID-shaped input
 * by taking the user part before `@` and dropping any `:device`
 * suffix. Anything that does not reduce to 7..15 digits is rejected
 * structurally — never silently truncated or padded.
 */
export const normalizeBanCheckNumber = (input) => {
    if (typeof input !== 'string' || input.length === 0) {
        fail('ban-check-invalid-number', 'a ban check needs the phone number as a non-empty string');
    }
    let candidate = input.trim();
    if (candidate.includes('@')) {
        candidate = candidate.split('@')[0] ?? '';
    }
    candidate = candidate.split(':')[0] ?? '';
    const digits = candidate.replace(/[\s\-()+]/g, '');
    if (!/^\d+$/.test(digits) || digits.length < MIN_BAN_CHECK_DIGITS || digits.length > MAX_BAN_CHECK_DIGITS) {
        fail('ban-check-invalid-number', `a ban check number must reduce to ${MIN_BAN_CHECK_DIGITS}..${MAX_BAN_CHECK_DIGITS} digits`, {
            digits: digits.length
        });
    }
    return digits;
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Ban status checker with an injectable provider port. One instance, no module-level state. */
export class BanChecker {
    provider;
    constructor(provider) {
        this.provider = provider;
    }
    async check(numberInput) {
        const number = normalizeBanCheckNumber(numberInput);
        if (this.provider === undefined) {
            fail('ban-check-no-provider', 'no ban check provider is configured: the recorded surface queries an external API whose endpoint and formats are not recorded in this tree, so a provider port must be injected');
        }
        let raw;
        try {
            raw = await this.provider(number);
        }
        catch (error) {
            return fail('ban-check-provider-failed', 'the ban check provider failed', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        if (!isRecord(raw) || typeof raw['banned'] !== 'boolean') {
            fail('ban-check-invalid-response', 'the ban check provider answered with a malformed result (expected an object with a boolean `banned`)');
        }
        const answer = raw;
        const result = { number, banned: answer.banned, checkedAt: Date.now(), official: false };
        if (answer.detail !== undefined) {
            if (typeof answer.detail !== 'string') {
                fail('ban-check-invalid-response', 'the ban check provider detail must be a string when present');
            }
            result.detail = answer.detail;
        }
        return result;
    }
}
/**
 * Recorded one-call surface: `checkBan(number)` — with the provider
 * port as the optional second argument, for the reason documented at
 * the top of this module.
 */
export const checkBan = async (number, provider) => new BanChecker(provider).check(number);
//# sourceMappingURL=ban-check.js.map