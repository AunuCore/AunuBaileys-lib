"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.storedJsonHasDuplicateKeys = void 0;
/**
 * Duplicate-key scan for stored JSON records (HB-1015 addendum 25).
 * JSON.parse silently keeps the last value for a repeated key, so a
 * stored record carrying the same key twice would load as a value
 * its writer never wrote. Both store families (auth-state records
 * and signal session records) refuse such text at their boundaries
 * through this one scanner.
 */
/**
 * HB-1015 addendum 25: duplicate keys in a stored JSON record
 * are corruption, not a spelling. JSON.parse resolves them
 * last-wins silently, so the first value vanishes and two
 * readers with different duplicate policies read different
 * facts from the same bytes — yet no writer in this tree can
 * produce them (JSON.stringify / Object.fromEntries emit each
 * key once), so a duplicate-key record is foreign or corrupt
 * by construction, the load-side mirror of the save domain.
 * The scan below walks the text JSON.parse already accepted,
 * tracking each object level's decoded keys (escapes decoded,
 * so "a" and "\u0061" collide exactly as they do in the
 * parsed object). Any duplicate — or a nesting depth no
 * record this store writes approaches — refuses the record.
 */
const MAX_STORED_JSON_DEPTH = 512;
const storedJsonHasDuplicateKeys = (text) => {
    const stack = [];
    let index = 0;
    let valueExpected = true;
    const skipWhitespace = () => {
        while (index < text.length) {
            const char = text[index];
            if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') {
                return;
            }
            index += 1;
        }
    };
    // Decode one JSON string starting at the opening quote;
    // undefined when the string is malformed (JSON.parse
    // already accepted the text, so this is defence in depth).
    const readString = () => {
        index += 1;
        let decoded = '';
        while (index < text.length) {
            const char = text[index];
            if (char === '"') {
                index += 1;
                return decoded;
            }
            if (char === '\\') {
                const escape = text[index + 1];
                if (escape === 'u') {
                    const hex = text.slice(index + 2, index + 6);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                        return undefined;
                    }
                    decoded += String.fromCharCode(Number.parseInt(hex, 16));
                    index += 6;
                }
                else if (escape === '"' || escape === '\\' || escape === '/') {
                    decoded += escape;
                    index += 2;
                }
                else if (escape === 'b') {
                    decoded += '\b';
                    index += 2;
                }
                else if (escape === 'f') {
                    decoded += '\f';
                    index += 2;
                }
                else if (escape === 'n') {
                    decoded += '\n';
                    index += 2;
                }
                else if (escape === 'r') {
                    decoded += '\r';
                    index += 2;
                }
                else if (escape === 't') {
                    decoded += '\t';
                    index += 2;
                }
                else {
                    return undefined;
                }
            }
            else {
                decoded += char;
                index += 1;
            }
        }
        return undefined;
    };
    const completeValue = () => {
        valueExpected = false;
        const top = stack[stack.length - 1];
        if (top !== undefined) {
            top.phase = 'after';
        }
    };
    for (;;) {
        skipWhitespace();
        if (index >= text.length) {
            return stack.length !== 0 || valueExpected;
        }
        const char = text[index];
        const top = stack[stack.length - 1];
        if (top !== undefined && top.kind === 'object' && top.phase === 'key') {
            if (char === '}') {
                index += 1;
                stack.pop();
                completeValue();
                continue;
            }
            if (char !== '"') {
                return true;
            }
            const key = readString();
            if (key === undefined || top.keys.has(key)) {
                return true;
            }
            top.keys.add(key);
            top.phase = 'colon';
            continue;
        }
        if (top !== undefined && top.kind === 'object' && top.phase === 'colon') {
            if (char !== ':') {
                return true;
            }
            index += 1;
            top.phase = 'value';
            valueExpected = true;
            continue;
        }
        if (valueExpected) {
            if (char === '{') {
                if (stack.length >= MAX_STORED_JSON_DEPTH) {
                    return true;
                }
                index += 1;
                stack.push({ kind: 'object', keys: new Set(), phase: 'key' });
                valueExpected = false;
                continue;
            }
            if (char === '[') {
                if (stack.length >= MAX_STORED_JSON_DEPTH) {
                    return true;
                }
                index += 1;
                stack.push({ kind: 'array', phase: 'value' });
                continue;
            }
            if (char === ']' && top !== undefined && top.kind === 'array') {
                index += 1;
                stack.pop();
                completeValue();
                continue;
            }
            if (char === '"') {
                if (readString() === undefined) {
                    return true;
                }
                completeValue();
                continue;
            }
            // A number / true / false / null scalar: JSON.parse
            // already judged its spelling; skip to its delimiter.
            while (index < text.length) {
                const scalarChar = text[index];
                if (scalarChar === ',' || scalarChar === '}' || scalarChar === ']' || scalarChar === ' ' || scalarChar === '\t' || scalarChar === '\n' || scalarChar === '\r') {
                    break;
                }
                index += 1;
            }
            completeValue();
            continue;
        }
        if (char === ',') {
            index += 1;
            if (top === undefined) {
                return true;
            }
            if (top.kind === 'object') {
                top.phase = 'key';
            }
            else {
                top.phase = 'value';
                valueExpected = true;
            }
            continue;
        }
        if (char === '}' && top !== undefined && top.kind === 'object') {
            index += 1;
            stack.pop();
            completeValue();
            continue;
        }
        if (char === ']' && top !== undefined && top.kind === 'array') {
            index += 1;
            stack.pop();
            completeValue();
            continue;
        }
        return true;
    }
};
exports.storedJsonHasDuplicateKeys = storedJsonHasDuplicateKeys;
//# sourceMappingURL=stored-json.js.map