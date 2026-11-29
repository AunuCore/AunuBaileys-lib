export declare const VOICE_RECOGNITION_DEFERRED_REASON = "no speech-recognition engine is recorded in recon-1481 (family D-1481-F); recognition runs only through a caller-injected port";
/** Registry bound on distinct scopes (invariant A: every collection is capped). */
export declare const MAX_VOICE_WAKE_SCOPES = 1000;
/** A wake phrase is a short spoken trigger, not a paragraph. */
export declare const MAX_VOICE_WAKE_PHRASE_LENGTH = 128;
/**
 * Normalise one side of a wake-phrase comparison: lowercase, drop
 * punctuation, collapse every whitespace run to one space, trim. Both
 * the stored phrase and each transcript pass through this same
 * function, so capitalisation and punctuation never decide a match.
 */
export declare const normalizeWakeText: (value: unknown, what?: string) => string;
export interface VoiceWakeMatch {
    /** The stored phrase, as supplied when it was set (not normalised). */
    phrase: string;
    /** The transcript remainder after the wake phrase, normalised; empty when the transcript was exactly the phrase. */
    remainder: string;
    /** The normalised transcript that matched. */
    transcript: string;
}
/**
 * The recorded phrase matcher, as a pure function: the transcript
 * matches when, after normalisation, it equals the phrase or begins
 * with the phrase followed by a word boundary — a phrase that merely
 * prefixes a longer word ('halo' inside 'halogen') does not match.
 * Returns the match (with the remainder a caller would hand to a
 * command parser) or null. An empty-after-normalisation phrase or
 * transcript is a structured rejection, never a silent non-match.
 */
export declare const matchVoiceWakePhrase: (transcript: unknown, phrase: unknown) => VoiceWakeMatch | null;
/**
 * Wake phrases by scope (a chat, a device, a session — the caller
 * chooses what a scope names). All state lives on the instance;
 * dispose() empties it. Setting a phrase for a new scope past the
 * scope cap is a structured rejection, never a silent eviction of
 * someone else's phrase.
 */
export declare class VoiceWakePhraseStore {
    private readonly phrases;
    setVoiceWakePhrase(scope: unknown, phrase: unknown): string;
    getVoiceWakePhrase(scope: unknown): string | undefined;
    removeVoiceWakePhrase(scope: unknown): boolean;
    /** Match a transcript against the phrase stored for one scope; no phrase stored means no match. */
    match(scope: unknown, transcript: unknown): VoiceWakeMatch | null;
    get size(): number;
    dispose(): void;
}
/**
 * The injected recognition port: the caller's engine owns audio
 * capture and speech-to-text; it pushes finished transcripts to the
 * handler and returns an unsubscribe function. This module never
 * opens a microphone or a socket itself.
 */
export interface VoiceRecognitionPort {
    subscribe(handler: (transcript: string) => void): () => void;
}
export interface VoiceWakeBinding {
    readonly scope: string;
    /** True until dispose() runs. */
    readonly active: boolean;
    dispose(): void;
}
export interface BindVoiceRecognitionOptions {
    scope: string;
    store: VoiceWakePhraseStore;
    onWake: (match: VoiceWakeMatch) => void;
    /** Receives transcripts the port pushed that were malformed (non-string / empty); without it they are dropped by the port contract check below. */
    onInvalidTranscript?: (value: unknown) => void;
}
/**
 * Bind an injected recognition port to one scope of a phrase store:
 * every transcript the port pushes is matched against the scope's
 * current phrase (a phrase changed or removed after binding takes
 * effect on the next transcript) and onWake fires only on a match.
 * dispose() unsubscribes exactly once and is idempotent, leaving zero
 * subscriptions behind (invariant A).
 */
export declare const bindVoiceRecognition: (port: unknown, options: BindVoiceRecognitionOptions) => VoiceWakeBinding;
//# sourceMappingURL=voice-wake.d.ts.map