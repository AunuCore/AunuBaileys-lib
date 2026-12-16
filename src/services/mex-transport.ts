// Mex transport primitive.
//
// The Mex wire shape is fully recorded by the shared iq helper
// (src/services/iq.ts, IqClient.queryMex): an iq stanza to the server
// in the 'w:mex' namespace whose <query> child carries a JSON
// { variables } body keyed by query_id, a <result> reply child holding
// a JSON envelope { data, errors? }, and the payload under
// data[dataPath]. This service is the public, generic form of that
// primitive: the caller supplies the variables, the query id and the
// data path recorded for their own operation. No query id or data path
// is invented here — operations whose ids are not recorded stay
// unsupported in their own families (see unsupported.ts).

import type { SessionPort } from '../client/client.js'
import { KernelError } from '../kernel/errors.js'
import type { DomainService } from './host.js'
import { IqClient } from './iq.js'

export class MexTransportService implements DomainService {
	readonly name = 'mex-transport'
	private readonly iq: IqClient
	// HB-631 addendum 11: the send-only services carried no
	// dispose latch — a disposed service kept querying. The
	// latch refuses the public surface after dispose;
	// start() clears it (the chats shape).
	private disposedFlag = false

	constructor(port: SessionPort) {
		this.iq = new IqClient(port)
	}

	start(): void {
		this.disposedFlag = false
	}

	dispose(): void {
		this.disposedFlag = true
	}

	private assertLive(): void {
		if (this.disposedFlag) {
			throw new KernelError('service/disposed', 'the mex transport service has been disposed', {})
		}
	}

	/**
	 * Run one Mex query through the recorded transport shape and return
	 * the payload at data[dataPath]. GraphQL errors, a non-JSON body and
	 * a missing data path are structured errors from the shared helper,
	 * never fabricated results.
	 */
	async executeMexQuery<T = unknown>(
		variables: Record<string, unknown>,
		queryId: string,
		dataPath: string
	): Promise<T> {
		this.assertLive()
		if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
			throw new KernelError('service/invalid-request', 'executeMexQuery requires a variables object', {})
		}

		if (typeof queryId !== 'string' || queryId.length === 0) {
			throw new KernelError('service/invalid-request', 'executeMexQuery requires a non-empty query id', {})
		}

		if (typeof dataPath !== 'string' || dataPath.length === 0) {
			throw new KernelError('service/invalid-request', 'executeMexQuery requires a non-empty data path', {})
		}

		return this.iq.queryMex<T>(variables, queryId, dataPath)
	}
}
