"use strict";
// Voice recognition (D-1488-B) — LOCAL injected-engine port surface.
//
// The recon delta for this surface records a NAME and nothing else:
// no wire shape, no stanza, no field, no limit is recorded for voice
// recognition in this tree, and the possible overlap with D-1481-F
// cannot be decided from the recon-1487 facts. Accordingly this
// module defines NO protocol surface at all. What it provides is a
// local injection contract: the caller supplies a recognition
// engine, this module validates the audio input at the boundary,
// validates the engine's output before returning it, and reports
// every failure as a structured KernelError whose code starts with
// 'voice-recognition/'. Any server-side transcription protocol
// stays DEFERRED until its shape is recorded.
//
// All state lives in class instances (no module singleton).
Object.defineProperty(exports, "__esModule", { value: true });
exports.VoiceRecognitionService = exports.MAX_VOICE_SAMPLE_RATE = exports.MIN_VOICE_SAMPLE_RATE = exports.MAX_VOICE_AUDIO_BYTES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
/** Local cap on one recognition input (16 MiB). A local bound, not a recorded wire limit. */
exports.MAX_VOICE_AUDIO_BYTES = 16 * 1024 * 1024;
/** Local sanitisation range for a caller-supplied sample rate. */
exports.MIN_VOICE_SAMPLE_RATE = 8_000;
exports.MAX_VOICE_SAMPLE_RATE = 48_000;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`voice-recognition/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * HB-1004 addendum 80: an own-property `length` shadow on a
 * host-supplied Uint8Array lies about the view size — an empty
 * array claiming 10 bytes passed the non-empty guard and a
 * 16 MiB+ array claiming 10 passed the cap. Read the real view
 * length through the typed-array prototype getter.
 */
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const actualByteLength = (value) => {
    try {
        return typedArrayByteLength !== undefined
            ? typedArrayByteLength.call(value)
            : new Uint8Array(value).byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 137: a throwing input/engine-result getter
// takes the structured refusal, never a raw escape.
const hostRead = (read, code, message) => {
    try {
        return read();
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        return fail(code, message);
    }
};
const validateInput = (input) => {
    if (!isRecord(input)) {
        fail('invalid-input', 'voice recognition input must be an object with audio bytes and a sample rate');
    }
    const record = input;
    // HB-1004 addendum 80: read audio exactly once and judge the
    // intrinsic length — re-reading let a flipping getter hand
    // the engine a value that was never validated, and a shadow
    // length defeated both the empty check and the cap. The
    // engine receives a copy of the validated bytes.
    const audioRaw = hostRead(() => record['audio'], 'invalid-input', 'voice recognition input could not be read (an accessor threw)');
    if (!(audioRaw instanceof Uint8Array)) {
        fail('invalid-input', 'voice recognition audio must be a non-empty Uint8Array');
    }
    const audioLength = actualByteLength(audioRaw);
    if (audioLength <= 0) {
        fail('invalid-input', 'voice recognition audio must be a non-empty Uint8Array');
    }
    if (audioLength > exports.MAX_VOICE_AUDIO_BYTES) {
        fail('audio-too-large', `voice recognition audio is at most ${exports.MAX_VOICE_AUDIO_BYTES} bytes, got ${audioLength}`, {
            size: audioLength
        });
    }
    const audio = new Uint8Array(audioRaw);
    const sampleRate = hostRead(() => record['sampleRate'], 'invalid-input', 'voice recognition input could not be read (an accessor threw)');
    if (typeof sampleRate !== 'number' || !Number.isSafeInteger(sampleRate) || sampleRate < exports.MIN_VOICE_SAMPLE_RATE || sampleRate > exports.MAX_VOICE_SAMPLE_RATE) {
        fail('invalid-input', `sampleRate must be an integer between ${exports.MIN_VOICE_SAMPLE_RATE} and ${exports.MAX_VOICE_SAMPLE_RATE}`, {
            sampleRate: typeof sampleRate === 'number' ? sampleRate : -1
        });
    }
    const language = hostRead(() => record['language'], 'invalid-input', 'voice recognition input could not be read (an accessor threw)');
    if (language !== undefined && (typeof language !== 'string' || language.length < 2 || language.length > 8 || !/^[A-Za-z0-9-]+$/.test(language))) {
        fail('invalid-input', 'language, when supplied, must be a 2-8 character alphanumeric/dash tag', {});
    }
    return {
        audio,
        sampleRate: sampleRate,
        ...(language !== undefined ? { language: language } : {})
    };
};
const validateResult = (raw) => {
    // HB-1004 addendum 80: read text exactly once — checking one
    // read and returning a later one let a flipping getter put
    // a number in result.text.
    const record = isRecord(raw) ? raw : undefined;
    const text = hostRead(() => record?.['text'], 'invalid-engine-result', 'the recognition engine result could not be read (an accessor threw)');
    // HB-1018 addendum 68: a lone surrogate in the engine's
    // text or language is not a recognition result — it
    // surfaced verbatim as the transcript.
    if (typeof text !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(text)) {
        return fail('invalid-engine-result', 'the recognition engine returned a result without a string text');
    }
    const result = { text };
    const confidence = hostRead(() => record['confidence'], 'invalid-engine-result', 'the recognition engine result could not be read (an accessor threw)');
    if (confidence !== undefined) {
        if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
            return fail('invalid-engine-result', 'the recognition engine returned a non-finite confidence');
        }
        result.confidence = Math.min(1, Math.max(0, confidence));
    }
    const language = hostRead(() => record['language'], 'invalid-engine-result', 'the recognition engine result could not be read (an accessor threw)');
    if (language !== undefined) {
        if (typeof language !== 'string' || language.length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(language)) {
            return fail('invalid-engine-result', 'the recognition engine returned a malformed language');
        }
        result.language = language;
    }
    return result;
};
/**
 * Voice recognition over an injected engine. Constructing the
 * service without an engine is allowed so the DEFERRED state is
 * explicit: recognize() then throws
 * 'voice-recognition/engine-not-configured' instead of pretending
 * a recognition happened.
 */
class VoiceRecognitionService {
    engine;
    constructor(engine) {
        this.engine = engine;
        const recognizeFn = engine === undefined || engine === null || typeof engine !== 'object' ? undefined : hostRead(() => engine.recognize, 'invalid-engine', 'the recognition engine could not be read (an accessor threw)');
        if (engine !== undefined && (typeof engine !== 'object' || engine === null || Array.isArray(engine) || typeof recognizeFn !== 'function')) {
            fail('invalid-engine', 'a supplied recognition engine must be an object with a recognize function');
        }
    }
    get hasEngine() {
        return this.engine !== undefined;
    }
    /** Recognise one audio input through the injected engine, validating both directions at the boundary. */
    async recognize(input) {
        const validated = validateInput(input);
        if (!this.engine) {
            fail('engine-not-configured', 'no speech recognition engine was injected; no recognition protocol or engine is recorded in this tree (deferred)');
        }
        const engine = this.engine;
        let raw;
        try {
            raw = await (0, thenable_js_1.adoptThenable)(engine.recognize(validated));
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.KernelError('voice-recognition/engine-failed', 'the injected recognition engine failed', {});
        }
        return validateResult(raw);
    }
    dispose() {
        // No owned resources: the engine belongs to the caller.
    }
}
exports.VoiceRecognitionService = VoiceRecognitionService;
//# sourceMappingURL=voice-recognition.js.map