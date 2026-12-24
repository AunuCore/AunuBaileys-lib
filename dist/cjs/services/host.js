"use strict";
// L5 domain services host.
//
// Domain services (messaging, groups, media, app-state, ...) plug into
// the kernel through this host. The host's one hard guarantee is
// isolation: a service that fails to start or dispose is reported in the
// result and never takes the other services down with it.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ServiceHost = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
// HB-676 addendum 193 (fix1922): a start/dispose ack of
// false/null is the service's definitive "not running / not
// released" verdict — discarding it recorded a refused start
// as running (never retried) and a refused dispose as
// released (restart over live resources). It faults like a
// throw; a void or object ack stays lawful.
// fix2142 (HB-676 addendum 261): the same verdict in its
// other shapes — a primitive (0, '', true, …), an array, or
// a result record carrying acknowledged:false or a
// non-empty error field — read as success the same way, so
// only a void or plain-object ack without definitive fields
// is lawful, mirroring the sibling ack sites. Only those
// definitive fields judge; a throwing field getter proves
// nothing and is guarded.
// fix2509: the same judgement reaches the registered
// service record and its start/dispose slots, and a
// non-empty errors field judges beside error.
const isDefinitiveRefusalRecord = (ack) => {
    if ((typeof ack !== 'object' && typeof ack !== 'function') || ack === null) {
        return false;
    }
    try {
        const record = ack;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        if (error === undefined || error === null || error === false || error === '') {
            return false;
        }
        if (typeof error === 'object') {
            return !(Array.isArray(error) && error.length === 0);
        }
        return error !== 0;
    }
    catch {
        return false;
    }
};
const isRefusedAck = (ack) => {
    if (ack === undefined) {
        return false;
    }
    if (ack === null || typeof ack !== 'object') {
        return true;
    }
    try {
        return Array.isArray(ack) || isDefinitiveRefusalRecord(ack);
    }
    catch {
        return true;
    }
};
const judgeLifecycleAck = (ack, service, phase) => {
    if (isRefusedAck(ack)) {
        throw new errors_js_1.KernelError(`service/${phase}-refused`, `the service "${service}" refused to ${phase}`, { service, phase });
    }
};
class ServiceHost {
    services = [];
    // HB-795 add. 17/24: identity registries beside the name
    // registry — the same service object (renamed between
    // registrations) or the same own start/dispose function
    // pair under two names used to register twice and run
    // its lifecycle twice.
    registeredObjects = new WeakSet();
    registeredPairs = [];
    started = [];
    startRun = null;
    disposeRun = null;
    /**
     * Bumped every time a dispose run begins. A start run captures the
     * generation it started under; a service whose start() resolves after
     * a dispose began is never recorded as running — the dispose run
     * already snapshotted without it, so the start run disposes it
     * itself instead of leaking a service no later dispose will reach.
     */
    generation = 0;
    /**
     * Register a service. Registration stays open after startAll(): a
     * service registered late is pending — it is never started implicitly
     * and starts on the next startAll() call.
     */
    register(service) {
        // HB-1004 addenda 8 + 31: snapshot name/start/dispose
        // exactly once and store the snapshot, never the caller's
        // live object. Re-reading service.name for the duplicate
        // check (and again at fault time) let a getter register
        // as 'media2' and then answer 'media', defeating the
        // duplicate-service refusal; a later mutation likewise
        // renamed a running service.
        // HB-1004 addenda 134/141: a throwing name/start/dispose
        // getter takes the same structured refusal as a malformed
        // service shape.
        let name;
        let start;
        let dispose;
        try {
            name = service && typeof service === 'object' && !Array.isArray(service) ? service.name : undefined;
            start = service && typeof service === 'object' && !Array.isArray(service) ? service.start : undefined;
            dispose = service && typeof service === 'object' && !Array.isArray(service) ? service.dispose : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-service', 'a service could not be read (an accessor threw)');
        }
        // HB-1018 addendum 65: a lone-surrogate service name is
        // not a name — it keyed the registry and echoed verbatim
        // into duplicate-service errors and fault records.
        if (typeof name !== 'string' ||
            name.length === 0 ||
            (0, safe_render_js_1.hasLoneSurrogate)(name) ||
            typeof start !== 'function' ||
            typeof dispose !== 'function') {
            throw new errors_js_1.ConfigError('invalid-service', 'a service must be an object with a non-empty string name and start/dispose functions');
        }
        // fix2509: a lawful service record or start/dispose
        // slot carrying a definitive refusal field
        // registered and ran — only the lifecycle ack was
        // judged. Each layer takes the same verdict an
        // error-only service takes.
        if (isDefinitiveRefusalRecord(service) || isDefinitiveRefusalRecord(start) || isDefinitiveRefusalRecord(dispose)) {
            throw new errors_js_1.ConfigError('invalid-service', 'a service or its start/dispose slot carried a definitive refusal field');
        }
        if (this.services.some((s) => s.name === name)) {
            throw new errors_js_1.ConfigError('duplicate-service', `a service named "${name}" is already registered`);
        }
        // HB-795 add. 17: the same object registered again
        // under a mutated name is the same service — its
        // start/dispose would run twice per lifecycle.
        if (this.registeredObjects.has(service)) {
            throw new errors_js_1.ConfigError('duplicate-service', `the service object registered as "${name}" is already registered`);
        }
        // HB-795 add. 24: the same own start/dispose function
        // pair under a second name is the same lifecycle
        // wearing another label. Prototype methods are not
        // own properties — two instances of one service
        // class stay distinct registrations.
        const ownsPair = Object.prototype.hasOwnProperty.call(service, 'start') && Object.prototype.hasOwnProperty.call(service, 'dispose');
        if (ownsPair && this.registeredPairs.some((pair) => pair.start === start && pair.dispose === dispose)) {
            throw new errors_js_1.ConfigError('duplicate-service', `the start/dispose pair registered as "${name}" is already registered`);
        }
        this.registeredObjects.add(service);
        if (ownsPair) {
            this.registeredPairs.push({ start, dispose });
        }
        this.services.push({
            name,
            start: () => start.call(service),
            dispose: () => dispose.call(service)
        });
    }
    /**
     * Start every not-yet-running service in registration order; faults are
     * collected, not thrown. Already-running services are never restarted,
     * and a call made while a start run is in flight joins that run instead
     * of starting the same services a second time. A call made while a
     * dispose run is in flight waits for the dispose to finish first, so
     * a service cannot start mid-dispose and escape the dispose snapshot.
     */
    async startAll() {
        if (this.disposeRun) {
            await this.disposeRun;
        }
        if (this.startRun) {
            return this.startRun;
        }
        const run = this.runStartAll();
        this.startRun = run;
        try {
            return await run;
        }
        finally {
            if (this.startRun === run) {
                this.startRun = null;
            }
        }
    }
    async runStartAll() {
        const faults = [];
        const generation = this.generation;
        // Snapshot: services registered while this run is in flight are
        // pending for the next run, not silently adopted by this one.
        for (const service of [...this.services]) {
            if (this.started.includes(service)) {
                continue;
            }
            try {
                // HB-676 addendum 61: adopt the service result so
                // a then() returning a rejected promise cannot
                // orphan that rejection.
                judgeLifecycleAck(await (0, thenable_js_1.adoptThenable)(service.start()), service.name, 'start');
            }
            catch (error) {
                faults.push({ service: service.name, phase: 'start', error });
                continue;
            }
            if (this.generation !== generation) {
                // A dispose began while this service was starting. The
                // dispose run snapshotted without it, so dispose it here
                // rather than recording a running service that no later
                // dispose will ever reach.
                try {
                    judgeLifecycleAck(await (0, thenable_js_1.adoptThenable)(service.dispose()), service.name, 'dispose');
                }
                catch (error) {
                    faults.push({ service: service.name, phase: 'dispose', error });
                }
                continue;
            }
            this.started.push(service);
        }
        return faults;
    }
    /**
     * Dispose started services in reverse order; faults are collected, not
     * thrown. Idempotent, and concurrent calls join one run instead of
     * disposing the same services twice.
     */
    async disposeAll() {
        if (this.disposeRun) {
            return this.disposeRun;
        }
        const run = this.runDisposeAll();
        this.disposeRun = run;
        try {
            return await run;
        }
        finally {
            if (this.disposeRun === run) {
                this.disposeRun = null;
            }
        }
    }
    async runDisposeAll() {
        // Runs synchronously at run start, before the first await below,
        // so any start resolving after this point sees the new generation.
        this.generation++;
        const faults = [];
        const toDispose = [...this.started].reverse();
        this.started = [];
        for (const service of toDispose) {
            try {
                judgeLifecycleAck(await (0, thenable_js_1.adoptThenable)(service.dispose()), service.name, 'dispose');
            }
            catch (error) {
                faults.push({ service: service.name, phase: 'dispose', error });
                // fix1922: a refused dispose keeps the service
                // recorded as running, so a later disposeAll
                // retries it and startAll never restarts it
                // over the unreleased resources. A throw keeps
                // the legacy verdict (the service is dropped).
                if (error instanceof errors_js_1.KernelError && error.code === 'service/dispose-refused' && !this.started.includes(service)) {
                    this.started.push(service);
                }
            }
        }
        return faults;
    }
    get runningCount() {
        return this.started.length;
    }
}
exports.ServiceHost = ServiceHost;
//# sourceMappingURL=host.js.map