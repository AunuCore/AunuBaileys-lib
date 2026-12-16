// USync protocols beyond status/contact (D-1741-B/C/D): business,
// sidelist and feature. The query-element shapes and parser outputs
// are the donor-recorded facts; parsing is defensive in this layer's
// style — a field is read only from the node the donor names, and an
// absent field stays absent instead of being fabricated.
//
// These builders/parsers are pure; ContactsService runs them over
// its recorded USync transport.

import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'
import { attrOf, childOf, iterateChildren, textOf } from './iq.js'

// ---- business (D-1741-B) -------------------------------------------------------

export interface BusinessInfo {
	verifiedName?: string
	verifiedLevel?: string
	profileTag?: string
	pnJid?: string
}

/** Query element: <business> with <verified_name/> + <profile v='2'/>. */
export const buildBusinessQueryElement = (profileVersion = '2'): BinaryNode => ({
	tag: 'business',
	attrs: {},
	content: [
		{ tag: 'verified_name', attrs: {} },
		{ tag: 'profile', attrs: { v: profileVersion } }
	]
})

/** User element: a <user> wrapping <business> with the recorded serial/tag children when present. */
export const buildBusinessUserElement = (user: { jid: string; verifiedNameSerial?: string; profileTag?: string }): BinaryNode => {
	const businessChildren: BinaryNode[] = []
	if (user.verifiedNameSerial !== undefined) {
		businessChildren.push({ tag: 'verified_name', attrs: { serial: user.verifiedNameSerial } })
	}

	if (user.profileTag !== undefined) {
		businessChildren.push({ tag: 'profile', attrs: { tag: user.profileTag } })
	}

	return { tag: 'user', attrs: { jid: user.jid }, content: [{ tag: 'business', attrs: {}, content: businessChildren }] }
}

/** Parse one <user>'s <business> answer into the recorded result shape. */
export const parseBusinessUser = (user: BinaryNode | undefined): BusinessInfo => {
	if (!user) {
		throw new KernelError('service/invalid-response', 'usync business response carried no user node', {})
	}

	const business = childOf(user, 'business')
	if (!business) {
		throw new KernelError('service/invalid-response', 'usync business response carried no business node', {})
	}

	const verifiedNameNode = childOf(business, 'verified_name')
	const profileNode = childOf(business, 'profile')
	const info: BusinessInfo = {}
	const verifiedName = verifiedNameNode ? (textOf(verifiedNameNode) ?? attrOf(verifiedNameNode, 'name')) : undefined
	if (verifiedName !== undefined && verifiedName.length > 0) {
		info.verifiedName = verifiedName
	}

	const verifiedLevel = verifiedNameNode ? (attrOf(verifiedNameNode, 'level') ?? attrOf(business, 'verified_level')) : undefined
	if (verifiedLevel !== undefined) {
		info.verifiedLevel = verifiedLevel
	}

	const profileTag = profileNode ? attrOf(profileNode, 'tag') : undefined
	if (profileTag !== undefined) {
		info.profileTag = profileTag
	}

	const pnJid = attrOf(user, 'jid')
	if (pnJid !== undefined) {
		info.pnJid = pnJid
	}

	return info
}

// ---- sidelist (D-1741-C) ---------------------------------------------------------

export interface SidelistInfo {
	type?: string
}

/** Query element: <sidelist addressing_mode='lid'/> (LID addressing is the recorded default). */
export const buildSidelistQueryElement = (lidAddressing = true): BinaryNode => ({
	tag: 'sidelist',
	attrs: lidAddressing ? { addressing_mode: 'lid' } : {}
})

/** User element for a sidelist deletion: a <user> wrapping <sidelist type='delete'/>. */
export const buildSidelistDeleteUserElement = (jid: string): BinaryNode => ({
	tag: 'user',
	attrs: { jid },
	content: [{ tag: 'sidelist', attrs: { type: 'delete' } }]
})

/** Parse one <user>'s sidelist answer; both the `sidelist` and `side_list` tags are recorded. */
export const parseSidelistUser = (user: BinaryNode | undefined): SidelistInfo => {
	if (!user) {
		throw new KernelError('service/invalid-response', 'usync sidelist response carried no user node', {})
	}

	const node = childOf(user, 'sidelist') ?? childOf(user, 'side_list')
	if (!node) {
		throw new KernelError('service/invalid-response', 'usync sidelist response carried no sidelist node', {})
	}

	const type = attrOf(node, 'type')
	return { ...(type !== undefined ? { type } : {}) }
}

// ---- feature (D-1741-D) ------------------------------------------------------------

/** The recorded USync feature names, in donor order. */
export const USYNC_FEATURES: readonly string[] = [
	'document',
	'encrypt',
	'encrypt_blist',
	'encrypt_contact',
	'encrypt_group_gen2',
	'encrypt_image',
	'encrypt_location',
	'encrypt_url',
	'encrypt_v2',
	'voip',
	'multi_agent'
]

/** Query element: <feature> with one child element per recorded feature. */
export const buildFeatureQueryElement = (features: readonly string[] = USYNC_FEATURES): BinaryNode => ({
	tag: 'feature',
	attrs: {},
	content: features.map((feature) => ({ tag: feature, attrs: {} }))
})

export interface FeatureInfo {
	features: Record<string, string>
	errorCode?: string
	errorText?: string
}

/** HB-982 addendum 128: feature children one parse examines (the sibling examined-budget shape). */
const MAX_FEATURE_EXAMINED = 8192

/** HB-982 addendum 128: longest feature value / error text surfaced — a stated token, never a body. */
const MAX_FEATURE_TEXT_LENGTH = 256

const RECORDED_FEATURE_TAGS: ReadonlySet<string> = new Set(USYNC_FEATURES)

/**
 * Parse one <user>'s <feature> answer into the recorded { feature: value } map (or the error shape).
 * HB-982 addendum 128: the walk ran over the raw content array
 * with no examined budget and no binding to the recorded feature
 * set — 20.000 arbitrary tags surfaced as features and a revoked
 * content proxy threw raw out of a parser contracted to
 * service/invalid-response. The walk runs through the guarded
 * child iterator under a budget, only recorded feature tags
 * surface (first copy wins), and values and error text take the
 * length cap.
 */
export const parseFeatureUser = (user: BinaryNode | undefined): FeatureInfo => {
	if (!user) {
		throw new KernelError('service/invalid-response', 'usync feature response carried no user node', {})
	}

	const featureNode = childOf(user, 'feature')
	if (!featureNode) {
		throw new KernelError('service/invalid-response', 'usync feature response carried no feature node', {})
	}

	const errorNode = childOf(featureNode, 'error')
	if (errorNode) {
		const errorCode = attrOf(errorNode, 'code')
		const errorText = textOf(errorNode)
		return {
			features: {},
			...(errorCode !== undefined && errorCode.length <= MAX_FEATURE_TEXT_LENGTH ? { errorCode } : {}),
			...(errorText !== undefined && errorText.length <= MAX_FEATURE_TEXT_LENGTH ? { errorText } : {})
		}
	}

	const features: Record<string, string> = {}
	let examined = 0
	for (const { tag, node: child } of iterateChildren(featureNode)) {
		examined += 1
		if (examined > MAX_FEATURE_EXAMINED) {
			break
		}

		if (!RECORDED_FEATURE_TAGS.has(tag) || features[tag] !== undefined) {
			continue
		}

		const value = attrOf(child, 'value') ?? textOf(child) ?? ''
		if (value.length > MAX_FEATURE_TEXT_LENGTH) {
			continue
		}

		features[tag] = value
	}

	return { features }
}
