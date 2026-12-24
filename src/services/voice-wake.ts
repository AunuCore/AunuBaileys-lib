// Voice wake-phrase surface (D-1481-F) — LOCAL surface.
//
// Recorded facts (spec fragment spec/catalog-fragments/p2-stickers.md,
// written before this code): the names bindVoiceRecognition,
// matchVoiceWakePhrase, and get/removeVoiceWakePhrase exist on the
// recorded surface. NOT recorded: any speech-recognition engine,
// audio format, or wire shape.
//
// Wake-phrase matching is pure local string logic, so it is built for
// real here: phrases are stored per scope on an explicit store
// instance (no module singleton), matching normalises both sides and
// requires a word boundary after the phrase. Actual speech
// recognition is DEFERRED as an engine — the only path to it is the
// caller-injected recognition port that bindVoiceRecognition binds:
// the port owns audio and models, this module owns phrases and
// matching, and a binding disposes to exactly zero subscriptions.

import { KernelError } from '../kernel/errors.js'

// ---- errors and bounds -----------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`voice/${code}`, message, context)
}

// fix2467 (HB-676 addendum 273): the definitive-field
// judgement — acknowledged:false, or a non-empty
// error/errors beside lawful bind material states its
// own failure, so the material must not bind as success.
// A callable carrier is judged like any other material,
// and a throwing accessor is unreadable, hence refused.
// Empty spellings stay lawful.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
		return false
	}

	try {
		const record = value as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const errors = record['errors']
		if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
			return true
		}

		const error = record['error']
		return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)
	} catch {
		return true
	}
}

export const VOICE_RECOGNITION_DEFERRED_REASON =
	'no speech-recognition engine is recorded in recon-1481 (family D-1481-F); recognition runs only through a caller-injected port'

/** Registry bound on distinct scopes (invariant A: every collection is capped). */
export const MAX_VOICE_WAKE_SCOPES = 1000
/** A wake phrase is a short spoken trigger, not a paragraph. */
export const MAX_VOICE_WAKE_PHRASE_LENGTH = 128
const MAX_TRANSCRIPT_LENGTH = 65536

// ---- guards -------------------------------------------------------------------------

const reqScope = (value: unknown): string => {
	if (typeof value !== 'string' || value.length === 0) {
		fail('invalid-input', 'a voice wake scope must be a non-empty string', { scope: String(value) })
	}

	return value as string
}

const reqText = (value: unknown, what: string, maxLength: number): string => {
	if (typeof value !== 'string' || value.length === 0) {
		fail('invalid-input', `${what} must be a non-empty string`, { what })
	}

	if ((value as string).length > maxLength) {
		fail('invalid-input', `${what} exceeds the ${maxLength}-character cap`, { what, length: (value as string).length })
	}

	return value as string
}

// ---- matching -------------------------------------------------------------------------

/**
 * Normalise one side of a wake-phrase comparison: lowercase, drop
 * punctuation, collapse every whitespace run to one space, trim. Both
 * the stored phrase and each transcript pass through this same
 * function, so capitalisation and punctuation never decide a match.
 */
export const normalizeWakeText = (value: unknown, what = 'text'): string => {
	const text = reqText(value, what, MAX_TRANSCRIPT_LENGTH)
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

export interface VoiceWakeMatch {
	/** The stored phrase, as supplied when it was set (not normalised). */
	phrase: string
	/** The transcript remainder after the wake phrase, normalised; empty when the transcript was exactly the phrase. */
	remainder: string
	/** The normalised transcript that matched. */
	transcript: string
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
export const matchVoiceWakePhrase = (transcript: unknown, phrase: unknown): VoiceWakeMatch | null => {
	const normalizedPhrase = normalizeWakeText(phrase, 'wake phrase')
	if (normalizedPhrase.length === 0) {
		fail('invalid-input', 'a wake phrase must contain at least one letter or digit', { what: 'wake phrase' })
	}

	const normalizedTranscript = normalizeWakeText(transcript, 'transcript')
	if (normalizedTranscript.length === 0) {
		return null
	}

	if (normalizedTranscript === normalizedPhrase) {
		return { phrase: phrase as string, remainder: '', transcript: normalizedTranscript }
	}

	if (normalizedTranscript.startsWith(`${normalizedPhrase} `)) {
		return { phrase: phrase as string, remainder: normalizedTranscript.slice(normalizedPhrase.length + 1), transcript: normalizedTranscript }
	}

	return null
}

// ---- per-scope phrase store --------------------------------------------------------------

/**
 * Wake phrases by scope (a chat, a device, a session — the caller
 * chooses what a scope names). All state lives on the instance;
 * dispose() empties it. Setting a phrase for a new scope past the
 * scope cap is a structured rejection, never a silent eviction of
 * someone else's phrase.
 */
export class VoiceWakePhraseStore {
	private readonly phrases = new Map<string, string>()

	setVoiceWakePhrase(scope: unknown, phrase: unknown): string {
		const id = reqScope(scope)
		const text = reqText(phrase, 'wake phrase', MAX_VOICE_WAKE_PHRASE_LENGTH)
		if (normalizeWakeText(text, 'wake phrase').length === 0) {
			fail('invalid-input', 'a wake phrase must contain at least one letter or digit', { scope: id })
		}

		if (!this.phrases.has(id) && this.phrases.size >= MAX_VOICE_WAKE_SCOPES) {
			fail('too-many-scopes', `voice wake phrases are capped at ${MAX_VOICE_WAKE_SCOPES} scopes`, { scope: id })
		}

		this.phrases.set(id, text)
		return text
	}

	getVoiceWakePhrase(scope: unknown): string | undefined {
		return this.phrases.get(reqScope(scope))
	}

	removeVoiceWakePhrase(scope: unknown): boolean {
		return this.phrases.delete(reqScope(scope))
	}

	/** Match a transcript against the phrase stored for one scope; no phrase stored means no match. */
	match(scope: unknown, transcript: unknown): VoiceWakeMatch | null {
		const phrase = this.getVoiceWakePhrase(scope)
		if (phrase === undefined) {
			return null
		}

		return matchVoiceWakePhrase(transcript, phrase)
	}

	get size(): number {
		return this.phrases.size
	}

	dispose(): void {
		this.phrases.clear()
	}
}

// ---- recognition port binding --------------------------------------------------------------

/**
 * The injected recognition port: the caller's engine owns audio
 * capture and speech-to-text; it pushes finished transcripts to the
 * handler and returns an unsubscribe function. This module never
 * opens a microphone or a socket itself.
 */
export interface VoiceRecognitionPort {
	subscribe(handler: (transcript: string) => void): () => void
}

export interface VoiceWakeBinding {
	readonly scope: string
	/** True until dispose() runs. */
	readonly active: boolean
	dispose(): void
}

export interface BindVoiceRecognitionOptions {
	scope: string
	store: VoiceWakePhraseStore
	onWake: (match: VoiceWakeMatch) => void
	/** Receives transcripts the port pushed that were malformed (non-string / empty); without it they are dropped by the port contract check below. */
	onInvalidTranscript?: (value: unknown) => void
}

/**
 * Bind an injected recognition port to one scope of a phrase store:
 * every transcript the port pushes is matched against the scope's
 * current phrase (a phrase changed or removed after binding takes
 * effect on the next transcript) and onWake fires only on a match.
 * dispose() unsubscribes exactly once and is idempotent, leaving zero
 * subscriptions behind (invariant A).
 */
export const bindVoiceRecognition = (port: unknown, options: BindVoiceRecognitionOptions): VoiceWakeBinding => {
	// fix2467: read subscribe exactly once under guard and
	// judge the port record and the slot — lawful material
	// carrying definitive failure fields takes the
	// invalid-port verdict an error-only port takes,
	// before anything subscribes.
	let subscribeSlot: unknown
	try {
		subscribeSlot = port && typeof port === 'object' ? (port as VoiceRecognitionPort).subscribe : undefined
	} catch {
		subscribeSlot = undefined
	}

	if (!port || typeof port !== 'object' || typeof subscribeSlot !== 'function' || hasDefinitiveFailureFields(port) || hasDefinitiveFailureFields(subscribeSlot)) {
		fail('invalid-port', `bindVoiceRecognition needs a recognition port with subscribe(): ${VOICE_RECOGNITION_DEFERRED_REASON}`, {})
	}

	if (!options || typeof options !== 'object' || hasDefinitiveFailureFields(options)) {
		fail('invalid-input', 'bindVoiceRecognition requires binding options', {})
	}

	// HB-1001: snapshot every option exactly once and validate
	// onInvalidTranscript like onWake — a non-function used to
	// pass bind and then throw a raw TypeError out of the
	// handler on the first malformed transcript.
	const scopeInput = options.scope
	const storeInput = options.store
	const onWakeInput = options.onWake
	const onInvalidInput = options.onInvalidTranscript
	const scope = reqScope(scopeInput)
	// fix2467: the store and both callbacks are bind
	// material like the options record — definitive
	// failure fields on any of them take invalid-input.
	if (hasDefinitiveFailureFields(storeInput) || !(storeInput instanceof VoiceWakePhraseStore)) {
		fail('invalid-input', 'bindVoiceRecognition requires a VoiceWakePhraseStore', { scope })
	}

	if (typeof onWakeInput !== 'function' || hasDefinitiveFailureFields(onWakeInput)) {
		fail('invalid-input', 'bindVoiceRecognition requires an onWake callback', { scope })
	}

	if (onInvalidInput !== undefined && (typeof onInvalidInput !== 'function' || hasDefinitiveFailureFields(onInvalidInput))) {
		fail('invalid-input', 'bindVoiceRecognition requires an onInvalidTranscript callback when supplied', { scope })
	}

	const store = storeInput
	// HB-775 addendum 30 (fix1908): the callbacks bind to
	// the options object they were read from — a method
	// keeping its audit state on `this` received undefined
	// (ESM strict) and threw out of the handler, so the
	// wake never recorded on the host's options.
	const onWake = onWakeInput.bind(options)
	const onInvalid = onInvalidInput?.bind(options)
	// HB-899 addendum 5: the handler starts INERT and only goes
	// live once the port's return has been validated as an
	// unsubscribe function. Registering it live meant a port
	// pushing synchronously inside subscribe() fired onWake
	// before the binding existed — and when the return turned
	// out not to be a function, the retained handler had
	// already run. An inert handler a broken port retains can
	// never fire.
	let active = false
	let disposed = false
	const unsubscribe = (subscribeSlot as VoiceRecognitionPort['subscribe']).call(port, (transcript: string) => {
		if (!active) {
			return
		}

		// HB-1001: an overlong transcript is malformed input for
		// this binding, exactly like a non-string one — route it
		// to onInvalidTranscript instead of letting store.match
		// throw voice/invalid-input out of the handler into the
		// port.
		if (typeof transcript !== 'string' || transcript.length === 0 || transcript.length > MAX_TRANSCRIPT_LENGTH) {
			onInvalid?.(transcript)
			return
		}

		const match = store.match(scope, transcript)
		if (match) {
			onWake(match)
		}
	})
	// fix2467: a definitive unsubscribe handle states its
	// own failure — it is refused here and never called;
	// the inert handler above stays inert.
	if (typeof unsubscribe !== 'function' || hasDefinitiveFailureFields(unsubscribe)) {
		fail('invalid-port', 'a recognition port subscribe() must return an unsubscribe function', { scope })
	}

	// HB-775 addendum 30 (fix1908): the unsubscribe runs
	// with `this` = the port that issued it — a method
	// reading its release state off the port threw in
	// dispose and the subscription never released.
	const boundUnsubscribe = (unsubscribe as () => unknown).bind(port)

	active = true
	return {
		scope,
		get active(): boolean {
			return active
		},
		dispose(): void {
			if (disposed) {
				return
			}

			// HB-899 addendum 5: the binding is marked disposed
			// only after the unsubscribe actually succeeds. A
			// throwing unsubscribe used to escape raw after
			// active was already cleared, so a second dispose
			// no-op'ed and the subscription leaked forever
			// (invariant A). Now the throw surfaces as the
			// structured dispose failure and dispose() can be
			// retried until the port releases the handler.
			try {
				const ack: unknown = boundUnsubscribe()
				// HB-676 addendum 188 (fix1911): a false/null
				// ack is the port's definitive "not released"
				// verdict — discarding it marked the binding
				// inactive over a handler still registered,
				// and a retry dispose no-oped. It takes the
				// dispose-failed path below, so dispose can
				// be retried; a void ack stays lawful.
				// fix2467: a definitive-refusal ack record is
				// the same "not released" verdict — dispose
				// stays retryable instead of marking inactive.
				if (ack === false || ack === null || hasDefinitiveFailureFields(ack)) {
					fail('dispose-failed', 'the recognition port unsubscribe refused the release; dispose() can be retried', { scope })
				}
			} catch (error) {
				fail('dispose-failed', 'the recognition port unsubscribe failed; dispose() can be retried', {
					scope,
					cause: error instanceof KernelError ? error.code : 'unknown'
				})
			}

			disposed = true
			active = false
		}
	}
}
