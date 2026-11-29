/** Local cap on one recognition input (16 MiB). A local bound, not a recorded wire limit. */
export declare const MAX_VOICE_AUDIO_BYTES: number;
/** Local sanitisation range for a caller-supplied sample rate. */
export declare const MIN_VOICE_SAMPLE_RATE = 8000;
export declare const MAX_VOICE_SAMPLE_RATE = 48000;
export interface VoiceRecognitionInput {
    /** Opaque audio bytes, handed to the injected engine untouched. */
    audio: Uint8Array;
    /** Samples per second of the audio; sanitised to MIN_VOICE_SAMPLE_RATE..MAX_VOICE_SAMPLE_RATE. */
    sampleRate: number;
    /** Optional language tag for the engine, e.g. 'id' or 'en-US' (local contract only). */
    language?: string;
}
export interface VoiceRecognitionResult {
    text: string;
    /** Engine confidence, sanitised into 0..1 when the engine reports one. */
    confidence?: number;
    /** Language the engine reports it recognised, when it reports one. */
    language?: string;
}
/**
 * The injected recognition engine. Its implementation (on-device,
 * remote, or otherwise) is entirely the caller's; no engine exists
 * in this tree.
 */
export interface SpeechRecognitionEnginePort {
    recognize(input: VoiceRecognitionInput): Promise<VoiceRecognitionResult>;
}
/**
 * Voice recognition over an injected engine. Constructing the
 * service without an engine is allowed so the DEFERRED state is
 * explicit: recognize() then throws
 * 'voice-recognition/engine-not-configured' instead of pretending
 * a recognition happened.
 */
export declare class VoiceRecognitionService {
    private readonly engine?;
    constructor(engine?: SpeechRecognitionEnginePort | undefined);
    get hasEngine(): boolean;
    /** Recognise one audio input through the injected engine, validating both directions at the boundary. */
    recognize(input: VoiceRecognitionInput): Promise<VoiceRecognitionResult>;
    dispose(): void;
}
//# sourceMappingURL=voice-recognition.d.ts.map