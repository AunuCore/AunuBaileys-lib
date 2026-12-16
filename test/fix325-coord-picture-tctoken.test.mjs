// Fix 3.0.25 coordinator regression tests — HB-1069
// picture slice: the profile-picture query carries the
// stored trusted-contact token as the <picture> child's
// content for regular users, never for our own picture,
// groups, or newsletters; a failing token read degrades
// to the plain query. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const PICTURE_URL = 'https://mmg.whatsapp.net/pic.jpg'

const makeService = (opts = {}) => {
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
		...(opts.port ?? {})
	}
	const service = new ContactsService(port, new TypedBus())
	service.start()
	return { service, queries }
}

// Batch 3.0.26 item 26: the token validator binds to a
// live window — a fixed 2025 stamp is expired and the
// token no longer rides. The fixture stamps the current
// time (the fix325-coord2-tctoken-wiring pattern).
const tokenNode = () => ({ tag: 'tctoken', attrs: { t: `${Math.floor(Date.now() / 1000)}` }, content: new Uint8Array([1, 2, 3]) })
const pictureChildOf = (queries) => queries[0].content.find((child) => child.tag === 'picture')

test('HB-1069 (picture slice): a regular-user picture query carries the stored token', async () => {
	const { service, queries } = makeService({ port: { buildTcTokenNode: async () => tokenNode() } })
	const url = await service.profilePictureUrl(PEER)
	assert.equal(url, PICTURE_URL)
	const picture = pictureChildOf(queries)
	assert.equal(picture.content?.length, 1, 'the token rides as the picture content')
	assert.equal(picture.content[0].tag, 'tctoken')
	assert.ok(Math.abs(Number(picture.content[0].attrs.t) - Math.floor(Date.now() / 1000)) <= 5, 'the live-window stamp rides verbatim')
	assert.deepEqual([...picture.content[0].content], [1, 2, 3])
	service.dispose()
})

test('HB-1069 (picture slice): our own picture never carries a token', async () => {
	let reads = 0
	const { service, queries } = makeService({
		port: {
			buildTcTokenNode: async () => {
				reads += 1
				return tokenNode()
			}
		}
	})
	await service.profilePictureUrl(SELF)
	assert.equal(reads, 0, 'the token is not even read for our own picture')
	assert.equal(pictureChildOf(queries).content, undefined)
	service.dispose()
})

test('HB-1069 (picture slice): a group picture query carries no token', async () => {
	const { service, queries } = makeService({ port: { buildTcTokenNode: async () => tokenNode() } })
	await service.profilePictureUrl(GROUP)
	assert.equal(pictureChildOf(queries).content, undefined)
	service.dispose()
})

test('HB-1069 (picture slice): a failing token read degrades to the plain query', async () => {
	const { service, queries } = makeService({
		port: {
			buildTcTokenNode: async () => {
				throw new Error('store down')
			}
		}
	})
	const url = await service.profilePictureUrl(PEER)
	assert.equal(url, PICTURE_URL, 'the picture still resolves')
	assert.equal(pictureChildOf(queries).content, undefined)
	service.dispose()
})

test('HB-1069 (picture slice) control: no token slot keeps the plain query', async () => {
	const { service, queries } = makeService()
	const url = await service.profilePictureUrl(PEER)
	assert.equal(url, PICTURE_URL)
	assert.equal(pictureChildOf(queries).content, undefined)
	service.dispose()
})
