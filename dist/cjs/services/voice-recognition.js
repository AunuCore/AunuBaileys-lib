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
// fix2464/fix2465/fix2466 (HB-676 addenda 270-272): the
// definitive-field judgement — acknowledged:false, or a
// non-empty error/errors beside lawful material states
// its own failure, so the material must not be accepted
// as success. A callable carrier is judged like any
// other material, and a throwing accessor is unreadable,
// hence refused. Empty spellings stay lawful.
const hasDefinitiveFailureFields = (value) => {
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
        return true;
    }
};
// fix2544 (HB-676 addendum 283): the answer carrier itself takes
// the definitive judgement before adoption sheds its fields — a lawful
// value inside a Promise/thenable carrying a definitive
// refusal field is the port stating its own failure, so
// the slot verdict below must not read the value as
// success. A plain (non-thenable) definitive value keeps
// the downstream judgement it already had; only the
// carrier needs judging here. A throwing `then` getter
// beside definitive fields is unreadable, hence definitive.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveFailureFields(value)) {
        return false;
    }
    try {
        return typeof value.then === 'function';
    }
    catch {
        return true;
    }
};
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
    // fix2465: a lawful input record carrying definitive
    // failure fields is a failed input read — it takes the
    // invalid-input verdict an error-only input takes,
    // before anything reaches the engine.
    if (!isRecord(input) || hasDefinitiveFailureFields(input)) {
        fail('invalid-input', 'voice recognition input must be an object with audio bytes and a sample rate');
    }
    const record = input;
    // HB-1004 addendum 80: read audio exactly once and judge the
    // intrinsic length — re-reading let a flipping getter hand
    // the engine a value that was never validated, and a shadow
    // length defeated both the empty check and the cap. The
    // engine receives a copy of the validated bytes.
    const audioRaw = hostRead(() => record['audio'], 'invalid-input', 'voice recognition input could not be read (an accessor threw)');
    // fix2465: definitive audio bytes are a failed audio
    // read beside lawful bytes — the same invalid-input
    // verdict, judged before the length bounds.
    if (hasDefinitiveFailureFields(audioRaw) || !(audioRaw instanceof Uint8Array)) {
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
    // fix2466: a lawful transcript carrying definitive
    // failure fields is the engine stating its own
    // failure — it takes the invalid-engine-result verdict
    // an error-only result takes, never the host.
    if (hasDefinitiveFailureFields(raw)) {
        return fail('invalid-engine-result', 'the recognition engine returned a result carrying definitive failure fields');
    }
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
        // fix2464: a lawful engine record or recognize slot
        // carrying definitive failure fields states its own
        // failure — the invalid-engine verdict an error-only
        // engine takes, at construction.
        if (engine !== undefined &&
            (typeof engine !== 'object' || engine === null || Array.isArray(engine) || typeof recognizeFn !== 'function' || hasDefinitiveFailureFields(engine) || hasDefinitiveFailureFields(recognizeFn))) {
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
            const answer = engine.recognize(validated);
            // fix2544: judge the answer carrier before
            // adopting it — a definitive Promise becomes
            // the error-only result validateResult already
            // refuses, and its settlement is swallowed so
            // a late rejection cannot orphan.
            if (isDefinitiveThenableAnswer(answer)) {
                void (0, thenable_js_1.adoptThenable)(answer).then(() => undefined, () => undefined);
                raw = { error: 'the recognition engine answered a definitive refusal' };
            }
            else {
                raw = await (0, thenable_js_1.adoptThenable)(answer);
            }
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