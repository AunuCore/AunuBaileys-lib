// fix327-c7-reconnect.test.mjs — batch 3.0.27 cluster C7
// items 54 (HB-992 addendum 3), 55 (HB-992 addendum 4)
// and 63 (HB-496 addendum 3).
//
// Item 54: a socket that connects and instantly drops
// (unexpected) reset the failure streak AND the instant-
// wait spin guard on every cycle, so with a microtask
// sleep the loop spun forever — maxAttempts never spent,
// onGiveUp never fired, and the pure-microtask cycle
// starved every timer in the process. An instant
// connect-drop cycle now charges the streak like a failed
// attempt, and an instant wait yields one macrotask so
// timers and dispose keep running. Proven in a child
// process: before the fix the child freezes (the parent
// kills it at the timeout), after it the give-up prints.
// Item 55: a socket factory resolving after its connect
// bound built an orphan socket nobody ended. A late
// factory result is now ended on arrival.
// Item 63: the settleWithin bound timer was unref'd, so a
// process awaiting only the reconnect verdict exited
// before onGiveUp. The bound is ref'd; disposal still
// cuts the race and clears it.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const execFileAsync = promisify(execFile)
const MANAGER_URL = new URL('../dist/esm/services/reconnect-manager.js', import.meta.url).href

const runChild = async (source) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix327-c7-'))
	const file = join(dir, 'child.mjs')
	writeFileSync(file, source)
	try {
		const { stdout } = await execFileAsync(process.execPath, [file], { timeout: 15_000 })
		return stdout
	} catch (err) {
		return `${err.stdout ?? ''}CHILD-FAILED ${err.code ?? ''} ${err.signal ?? ''}`
	}
}

const socketStub = `
const makeSocket = () => {
	const handlers = new Map()
	return {
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => handlers.delete(event)
			}
		},
		async connect() {
			handlers.get('close')?.({ code: 1006, unexpected: true })
		},
		async end() {}
	}
}
`

test('HB-992 add.3: instant connect-drop cycles spend the attempt budget and give up', async () => {
	const stdout = await runChild(`
import { createReconnectManager } from ${JSON.stringify(MANAGER_URL)}
${socketStub}
let builds = 0
let gaveUp = false
setTimeout(() => console.log('TICK'), 0)
const manager = createReconnectManager({
	connect: async () => {
		builds += 1
		return makeSocket()
	},
	onGiveUp: () => {
		gaveUp = true
		console.log('GAVEUP builds=' + builds)
	},
	sleep: async () => {},
	maxAttempts: 5,
	antiBan: false
})
await manager.start()
while (!gaveUp) {
	await new Promise((resolve) => setTimeout(resolve, 5))
}
await manager.dispose()
`)
	assert.match(stdout, /GAVEUP builds=5/, `the budget must spend and give up, got: ${JSON.stringify(stdout)}`)
	assert.ok(stdout.indexOf('TICK') < stdout.indexOf('GAVEUP'), `timers must run during the loop, got: ${JSON.stringify(stdout)}`)
})

test('HB-992 add.3: without a budget the spin guard gives up on instant cycles', async () => {
	const stdout = await runChild(`
import { createReconnectManager } from ${JSON.stringify(MANAGER_URL)}
${socketStub}
let builds = 0
let gaveUp = false
const manager = createReconnectManager({
	connect: async () => {
		builds += 1
		return makeSocket()
	},
	onGiveUp: () => {
		gaveUp = true
		console.log('GAVEUP builds=' + builds)
	},
	sleep: async () => {},
	antiBan: false
})
await manager.start()
while (!gaveUp) {
	await new Promise((resolve) => setTimeout(resolve, 5))
}
await manager.dispose()
`)
	const match = /GAVEUP builds=(\d+)/.exec(stdout)
	assert.ok(match, `the spin guard must give up, got: ${JSON.stringify(stdout)}`)
	assert.ok(Number(match[1]) <= 40, `the loop must stop at the spin limit, built ${match[1]} sockets`)
})

// HB-992 addendum 7 supersedes the addendum-3 control's
// premise: a macrotask-touched cycle earns the streak reset
// only past the stability floor, so the 60 ms first session
// below is a young session whose charge stands — the budget
// spends on it and the two instant cycles after it (3 builds,
// not 4). The pure-microtask settlement addendum 3 filed is
// unchanged (the two tests above).
test('HB-992 add.3 control (add.7): a 60 ms session is young and does not reset the streak', async () => {
	const stdout = await runChild(`
import { createReconnectManager } from ${JSON.stringify(MANAGER_URL)}
const makeSocket = (dropAfterMs) => {
	const handlers = new Map()
	return {
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => handlers.delete(event)
			}
		},
		async connect() {
			if (dropAfterMs === 0) {
				// Instant drop: the close lands during
				// connect itself.
				handlers.get('close')?.({ code: 1006, unexpected: true })
			} else {
				setTimeout(() => handlers.get('close')?.({ code: 1006, unexpected: true }), dropAfterMs)
			}
		},
		async end() {}
	}
}
let builds = 0
let gaveUp = false
const manager = createReconnectManager({
	connect: async () => {
		builds += 1
		// First socket lives 60 ms (a real session that later
		// drops); later sockets drop instantly.
		return makeSocket(builds === 1 ? 60 : 0)
	},
	onGiveUp: () => {
		gaveUp = true
		console.log('GAVEUP builds=' + builds)
	},
	sleep: async () => {},
	maxAttempts: 3,
	antiBan: false
})
await manager.start()
while (!gaveUp) {
	await new Promise((resolve) => setTimeout(resolve, 5))
}
await manager.dispose()
`)
	// HB-992 addendum 7: the 60 ms session is young (under
	// the stability floor), so its charge stands and the
	// budget spends on it plus two instant cycles: 3 builds.
	assert.match(stdout, /GAVEUP builds=3/, `a young session must not reset the streak, got: ${JSON.stringify(stdout)}`)
})

test('HB-992 add.4: a factory resolving after its bound has its socket ended', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		let lateEndCalls = 0
		let lateConnectCalls = 0
		const giveUps = []
		const manager = createReconnectManager({
			connect: () =>
				new Promise((resolve) => {
					setTimeout(() => {
						resolve({
							events: {
								on: () => () => {}
							},
							async connect() {
								lateConnectCalls += 1
							},
							async end() {
								lateEndCalls += 1
							}
						})
					}, 80)
				}),
			onGiveUp: (code) => giveUps.push(code),
			sleep: async () => {},
			maxAttempts: 1,
			connectTimeoutMs: 30,
			antiBan: false
		})
		try {
			await manager.start()
			const deadline = Date.now() + 3000
			while (Date.now() < deadline && lateEndCalls === 0) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
			assert.equal(giveUps.length, 1, 'the bounded factory counts as a failed attempt and gives up')
			assert.equal(lateEndCalls, 1, 'the late socket is ended on arrival, never left orphaned')
			assert.equal(lateConnectCalls, 0, 'the late socket is never connected')
		} finally {
			await manager.dispose()
		}
	} finally {
		clearInterval(keepalive)
	}
})

test('HB-496 add.3: a process awaiting only the give-up stays alive for it', async () => {
	const stdout = await runChild(`
import { createReconnectManager } from ${JSON.stringify(MANAGER_URL)}
const manager = createReconnectManager({
	connect: () => new Promise(() => {}),
	onGiveUp: () => console.log('GAVEUP'),
	sleep: async () => {},
	maxAttempts: 1,
	connectTimeoutMs: 50,
	antiBan: false
})
await manager.start()
await manager.dispose()
`)
	assert.match(stdout, /GAVEUP/, `the connect bound must fire and give up before exit, got: ${JSON.stringify(stdout)}`)
})
