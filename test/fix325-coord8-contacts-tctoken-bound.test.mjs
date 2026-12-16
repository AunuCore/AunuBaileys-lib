// fix325-coord8-contacts-tctoken-bound.test.mjs — batch
// 3.0.25 COORD8 item 341 (HB-1069 addendum 3): the
// contacts tc-token attach read was awaited without a
// bound, so a token read that never settled parked
// profilePictureUrl forever and the picture query never
// departed. The read now races the written attach bound
// (the presence mirror): a timeout degrades to the
// plain query. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PICTURE_URL = 'https://mmg.whatsapp.net/pic.jpg'

const makeService = (buildTcTokenNode) => {
	const queries = []
	const port = {
		query: async (node) => {
			queries.push(node)
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'picture', attrs: { url: PICTURE_URL } }]
			}
		},
		sendNode: () => {},
		onNode: () => () => {},
		creds: () => ({ me: { id: SELF } }),
		buildTcTokenNode
	}
	const service = new ContactsService(port, new TypedBus())
	service.start()
	return { service, queries }
}

const pictureChildOf = (queries) => queries[0].content.find((child) => child.tag === 'picture')

test('item 341: a hanging tc-token read degrades to the plain picture query at the bound', async () => {
	const { service, queries } = makeService(() => new Promise(() => {}))
	const started = Date.now()
	const url = await service.profilePictureUrl(PEER)
	const elapsed = Date.now() - started
	assert.equal(url, PICTURE_URL, 'the picture query departed and resolved')
	assert.equal(queries.length, 1, 'exactly one picture query departed')
	assert.equal(pictureChildOf(queries).content, undefined, 'the query departed tokenless')
	assert.ok(elapsed >= 4_000 && elapsed < 9_000, `the bound fired (elapsed ${elapsed}ms)`)
	service.dispose()
})

test('item 341: a token read settling after the bound cannot take the picture back', async () => {
	let rejectLate
	const hanging = new Promise((_resolve, reject) => {
		rejectLate = reject
	})
	const { service, queries } = makeService(() => hanging)
	const url = await service.profilePictureUrl(PEER)
	assert.equal(url, PICTURE_URL)
	assert.equal(pictureChildOf(queries).content, undefined)
	// The losing read rejects after the bound: the race
	// kept handlers on it, so nothing orphans and the
	// settled picture stands.
	rejectLate(new Error('store down late'))
	await new Promise((resolve) => setTimeout(resolve, 50))
	assert.equal(queries.length, 1)
	service.dispose()
})

test('item 341 control: a prompt token read still attaches', async () => {
	const tokenNode = { tag: 'tctoken', attrs: { t: `${Math.floor(Date.now() / 1000)}` }, content: new Uint8Array([1, 2, 3]) }
	const { service, queries } = makeService(async () => tokenNode)
	const url = await service.profilePictureUrl(PEER)
	assert.equal(url, PICTURE_URL)
	assert.equal(pictureChildOf(queries).content?.[0]?.tag, 'tctoken', 'the token rides when the read answers in time')
	service.dispose()
})
