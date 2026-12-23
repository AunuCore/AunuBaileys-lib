// fix1813 (HB-775 addendum 13): SessionWatchdogService snapshotted
// isConnected/isHealthy/now unbound — method probes ran with an
// undefined/watchdog `this`, threw, and every check degraded to
// 'unknown', silencing deaf reports. The trio binds to options.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

test('fix1813: watchdog probes and clock run with the host options as this', () => {
	const options = {
		bus: { emit: () => {} },
		quietAfterMs: 600_000,
		isConnected() {
			this.connectedReads = (this.connectedReads ?? 0) + 1
			return this.connected ?? true
		},
		isHealthy() {
			this.healthyReads = (this.healthyReads ?? 0) + 1
			return this.healthy ?? true
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return this.t ?? 1_000_000
		}
	}
	const watchdog = new SessionWatchdogService(options)
	assert.equal(watchdog.checkNow(), false, 'a connected healthy session is not deaf')
	assert.ok(options.connectedReads >= 1, 'isConnected saw options state')
	assert.ok(options.healthyReads >= 1, 'isHealthy saw options state')
	assert.ok(options.nows >= 1, 'now counted on options, not the watchdog')
	watchdog.dispose()
})
