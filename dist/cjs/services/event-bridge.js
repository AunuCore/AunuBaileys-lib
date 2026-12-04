"use strict";
// Client-to-service event bridge.
//
// The client facade owns its own bus (ClientEventMap: 'connection',
// 'close', 'pairingState', 'qr', 'pairingCode', 'creds',
// 'prekeys.upload'), while the domain services announce on the service
// bus (ServiceEventMap). This bridge is the composition point between
// the two: it forwards the client lifecycle facts that have a declared
// service event — connection state and credential saves — and nothing
// else. Pairing challenges (qr / pairingCode / pairingState) have no
// service-map counterpart and stay client-bus only.
//
// The bridge holds no state beyond its subscriptions; dispose()
// removes every one of them, so a disposed bridge forwards nothing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ClientEventBridge = void 0;
const errors_js_1 = require("../kernel/errors.js");
class ClientEventBridge {
    clientBus;
    serviceBus;
    name = 'event-bridge';
    offs = [];
    constructor(clientBus, serviceBus) {
        this.clientBus = clientBus;
        this.serviceBus = serviceBus;
        // HB-832: refuse missing buses at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError on the first subscription.
        if (!clientBus || typeof clientBus !== 'object' || typeof clientBus.on !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a client bus with on()', {});
        }
        if (!serviceBus || typeof serviceBus !== 'object' || typeof serviceBus.emit !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'ClientEventBridge requires a service bus with emit()', {});
        }
    }
    start() {
        if (this.offs.length > 0) {
            return;
        }
        this.offs.push(this.clientBus.on('connection', (payload) => {
            this.serviceBus.emit('connection.update', {
                connection: payload.state,
                ...(payload.state === 'open' ? { isOnline: true } : {}),
                ...(payload.reason !== undefined ? { reason: payload.reason } : {})
            });
        }));
        this.offs.push(this.clientBus.on('close', (payload) => {
            this.serviceBus.emit('connection.update', {
                connection: 'closed',
                isOnline: false,
                ...(payload.reason !== undefined ? { reason: payload.reason } : {})
            });
        }));
        this.offs.push(this.clientBus.on('creds', () => {
            // The client event fires only after the creds write has
            // succeeded; the service payload names no changed fields
            // because the client event does not diff them either.
            this.serviceBus.emit('creds.update', {});
        }));
    }
    dispose() {
        for (const off of this.offs.splice(0)) {
            off();
        }
    }
}
exports.ClientEventBridge = ClientEventBridge;
//# sourceMappingURL=event-bridge.js.map