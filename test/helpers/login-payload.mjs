// HB-1035 add. 22 rig support: a login ClientPayload carries
// the username varint (field 1); a registration payload does
// not. Rigs answer a login payload with the success stanza,
// mirroring the recorded wire flow post-login housekeeping
// launches behind.
export const SUCCESS_STANZA = { tag: 'success', attrs: { t: '1700000000' }, content: [] }

export const payloadIsLogin = (bytes) => {
	if (!(bytes instanceof Uint8Array)) {
		return false
	}

	let offset = 0
	const readVarint = () => {
		let value = 0
		let shift = 0
		while (offset < bytes.length && shift < 35) {
			const byte = bytes[offset]
			offset += 1
			value += (byte & 0x7f) * 2 ** shift
			if ((byte & 0x80) === 0) {
				return value
			}

			shift += 7
		}

		return undefined
	}

	while (offset < bytes.length) {
		const tag = readVarint()
		if (tag === undefined) {
			return false
		}

		const field = Math.floor(tag / 8)
		const wire = tag % 8
		if (field === 1 && wire === 0) {
			return true
		}

		if (wire === 0) {
			if (readVarint() === undefined) {
				return false
			}
		} else if (wire === 2) {
			const length = readVarint()
			if (length === undefined) {
				return false
			}

			offset += length
		} else {
			return false
		}
	}

	return false
}
