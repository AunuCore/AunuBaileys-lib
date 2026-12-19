// fix332-fix1639-release-dead-unsubscribe-restart —
// HB-899 addendum 21 (batch 3.0.32 item 71): an
// unsubscribe handle revoked after start bricked every
// restart in PresenceService and NotificationsService —
// the release path never re-judged liveness, the dead
// handle answered typeof 'function', every call threw,
// and the handle stayed retained forever. A handle that
// is not live at release is now treated as released,
// the groups settleUnsubscribe discipline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const makePort = (revokeAfterStart) => {
	const revokes = []
	const port = {
		onNode: () => {
			if (revokeAfterStart) {
				const { proxy, revoke } = Proxy.revocable(function () {}, {})
				revokes.push(revoke)
				return proxy
			}
			return () => {}
		},
		sendNode: () => {},
		creds: () => ({ me: { id: '999@s.whatsapp.net' } }),
		query: async () => ({ tag: 'iq', attrs: {}, content: [] })
	}
	return { port, revokes }
}

const cycle = (makeSvc, revokeAfterStart) => {
	const { port, revokes } = makePort(revokeAfterStart)
	const svc = makeSvc(port)
	svc.start()
	for (const revoke of revokes) revoke()
	svc.dispose()
	svc.start()
	svc.dispose()
}

test('control: normal handles restart cleanly in both services', () => {
	cycle((port) => new PresenceService(port), false)
	cycle((port) => new NotificationsService(port), false)
})

test('handles revoked after start no longer brick the restart', () => {
	cycle((port) => new PresenceService(port), true)
	cycle((port) => new NotificationsService(port), true)
})
