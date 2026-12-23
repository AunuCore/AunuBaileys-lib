import type { SessionPort } from '../client/client.js';
import type { DomainService } from './host.js';
export declare class MexTransportService implements DomainService {
    readonly name = "mex-transport";
    private readonly iq;
    private disposedFlag;
    private generation;
    constructor(port: SessionPort);
    start(): void;
    dispose(): void;
    private assertLive;
    /**
     * Run one Mex query through the recorded transport shape and return
     * the payload at data[dataPath]. GraphQL errors, a non-JSON body and
     * a missing data path are structured errors from the shared helper,
     * never fabricated results.
     */
    executeMexQuery<T = unknown>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T>;
}
//# sourceMappingURL=mex-transport.d.ts.map