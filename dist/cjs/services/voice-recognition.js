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
/** Local cap on one recognition input (16 MiB). A local bound, not a recorded wire limit. */
exports.MAX_VOICE_AUDIO_BYTES = 16 * 1024 * 1024;
/** Local sanitisation range for a caller-supplied sample rate. */
exports.MIN_VOICE_SAMPLE_RATE = 8_000;
exports.MAX_VOICE_SAMPLE_RATE = 48_000;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`voice-recognition/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const validateInput = (input) => {
    if (!isRecord(input)) {
        fail('invalid-input', 'voice recognition input must be an object with audio bytes and a sample rate');
    }
    const record = input;
    if (!(record['audio'] instanceof Uint8Array)) {
        fail('invalid-input', 'voice recognition audio must be a non-empty Uint8Array');
    }
    const audio = record['audio'];
    if (audio.length === 0) {
        fail('invalid-input', 'voice recognition audio must be a non-empty Uint8Array');
    }
    if (audio.length > exports.MAX_VOICE_AUDIO_BYTES) {
        fail('audio-too-large', `voice recognition audio is at most ${exports.MAX_VOICE_AUDIO_BYTES} bytes, got ${audio.length}`, {
            size: audio.length
        });
    }
    const sampleRate = record['sampleRate'];
    if (typeof sampleRate !== 'number' || !Number.isSafeInteger(sampleRate) || sampleRate < exports.MIN_VOICE_SAMPLE_RATE || sampleRate > exports.MAX_VOICE_SAMPLE_RATE) {
        fail('invalid-input', `sampleRate must be an integer between ${exports.MIN_VOICE_SAMPLE_RATE} and ${exports.MAX_VOICE_SAMPLE_RATE}`, {
            sampleRate: typeof sampleRate === 'number' ? sampleRate : -1
        });
    }
    const language = record['language'];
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
    if (!isRecord(raw) || typeof raw['text'] !== 'string') {
        return fail('invalid-engine-result', 'the recognition engine returned a result without a string text');
    }
    const result = { text: raw['text'] };
    const confidence = raw['confidence'];
    if (confidence !== undefined) {
        if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
            return fail('invalid-engine-result', 'the recognition engine returned a non-finite confidence');
        }
        result.confidence = Math.min(1, Math.max(0, confidence));
    }
    const language = raw['language'];
    if (language !== undefined) {
        if (typeof language !== 'string' || language.length === 0) {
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
        if (engine !== undefined && (typeof engine !== 'object' || engine === null || typeof engine.recognize !== 'function')) {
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
            raw = await engine.recognize(validated);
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