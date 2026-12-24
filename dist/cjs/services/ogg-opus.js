"use strict";
// OGG/Opus packetization utilities (D-1721-A) — LOCAL pure surface.
//
// Recorded facts this module implements (farmed donor diff, ledger
// entry D-1721-A): WhatsApp's native voice notes pack several 20 ms
// Opus frames per packet (TOC "code 3", e.g. 3x20ms = 60 ms), while
// libopus/ffmpeg emit one frame per packet ("code 0"); iOS WhatsApp
// refuses code-0 voice notes. The recorded repair regroups a code-0
// OGG/Opus stream into code-3 packets: parse the Ogg pages into
// packets, keep the OpusHead/OpusTags packets as the first two pages,
// then group consecutive same-configuration frames (at most
// framesPerPacket per group) into one code-3 packet per Ogg page,
// stamping each page granule with preSkip + cumulative frame samples
// and marking the final page EOS. Anything that is not a code-0
// OGG/Opus stream is returned untouched, byte for byte.
//
// This module is deliberately NOT wired into the send path: it is the
// pure local utility the recorded algorithm describes. Frame duration
// per TOC configuration follows the recorded table (RFC 6716 section
// 3.1 values as recorded in the diff).
Object.defineProperty(exports, "__esModule", { value: true });
exports.repacketizeOggOpusToCode3 = exports.oggOpusDurationSamples = exports.parseOggOpusPackets = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
// HB-1004 addendum 217: the shape probe itself throws on a
// revoked proxy — a value that cannot answer its own shape is
// simply not bytes, so the structured verdict speaks.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`media/${code}`, message, context);
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2287 (HB-801 addendum 14): bytes carrying a definitive
// refusal field — acknowledged:false or a present,
// non-empty error/errors — state their own failure, so a
// lawful stream riding beside it must not parse, prove a
// duration, or repacketize as success. This is the ack
// judgement of fix2136/2137 applied to the OGG byte
// surface. A throwing accessor is unreadable, hence
// refused, never a raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        if (value === null || typeof value !== 'object') {
            return false;
        }
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (Boolean(error) && !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record['errors'];
        return Boolean(errors) && !(isArrayValue(errors) && errors.length === 0);
    }
    catch {
        return true;
    }
};
/**
 * fix2151 (HB-982 addendum 255): the reader's input cap,
 * judged from the intrinsic length before any copy — the
 * metadata computation's 64 MiB class (media-inspect),
 * which is also the largest input its in-tree callers
 * hand this reader. An oversize stream used to be copied
 * whole before the first verdict.
 */
const MAX_OGG_OPUS_INPUT_BYTES = 64 * 1024 * 1024;
// ---- Ogg CRC (polynomial 0x04c11db7, MSB-first, no reflection) ----------------
const OGG_CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = (i << 24) >>> 0;
        for (let j = 0; j < 8; j++) {
            r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
        }
        table[i] = r >>> 0;
    }
    return table;
})();
const oggPageCrc = (page) => {
    let crc = 0;
    for (let i = 0; i < page.length; i++) {
        crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0;
    }
    return crc >>> 0;
};
// ---- Opus frame duration --------------------------------------------------------
/** Frame duration in 48 kHz samples for one TOC configuration value. */
const opusFrameSamples48k = (config) => {
    const c = config & 0x1f;
    const ms = c < 12 ? [10, 20, 40, 60][c % 4] : c < 16 ? (c % 2 === 0 ? 10 : 20) : [2.5, 5, 10, 20][c % 4];
    return Math.round(ms * 48);
};
const readUint32LE = (bytes, offset) => ((bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>>
    0);
const startsWithAscii = (bytes, offset, text) => {
    if (offset + text.length > bytes.length) {
        return false;
    }
    for (let i = 0; i < text.length; i++) {
        if (bytes[offset + i] !== text.charCodeAt(i)) {
            return false;
        }
    }
    return true;
};
/** One Opus frame-length field (RFC 6716 section 3.2): one byte below 252, else the two-byte form. */
const decodeOpusFrameLength = (packet, offset) => {
    if (offset >= packet.length) {
        return undefined;
    }
    const first = packet[offset];
    if (first < 252) {
        return { length: first, next: offset + 1 };
    }
    if (offset + 1 >= packet.length) {
        return undefined;
    }
    return { length: first + 4 * packet[offset + 1], next: offset + 2 };
};
/**
 * Largest frame-data length one Opus frame may carry: the
 * two-byte length form tops out at 255 + 4 * 255, and a
 * frame past it is not decodable however its length was
 * spelled (HB-1041 addendum 8).
 */
const MAX_OPUS_FRAME_BYTES = 1275;
/**
 * The 48 kHz sample count of one audio packet, judged by its
 * frame structure (HB-1041 addendum 3) — undefined when the
 * packet's own bytes do not carry the frames its TOC claims:
 * code 1 needs an even payload of at least two bytes (two
 * equal frames), code 2 needs its length field present with
 * both frames non-empty, code 3 needs its frame-count byte,
 * padding length and (for VBR) frame lengths present and
 * fitting, no zero-length frame, and a packet duration
 * within the 120 ms Opus packet bound. A code-0 packet is
 * one frame whose data is the rest of the packet; a bare
 * TOC carries a zero-byte frame no decoder can open, so
 * it proves no duration (HB-1041 addendum 9, the
 * repacketize verdict of HB-801 addendum 7). HB-1041 addendum 8:
 * every frame, however its length is derived, must also fit
 * the 1275-byte frame bound — an over-long frame used to
 * probe as a duration no decoder could play.
 */
const opusPacketSamples = (packet) => {
    if (packet.length < 1) {
        return undefined;
    }
    const toc = packet[0];
    const code = toc & 0x03;
    const frameSamples = opusFrameSamples48k(toc >> 3);
    if (code === 0) {
        return packet.length - 1 >= 1 && packet.length - 1 <= MAX_OPUS_FRAME_BYTES ? frameSamples : undefined;
    }
    if (code === 1) {
        const payload = packet.length - 1;
        return payload >= 2 && payload % 2 === 0 && payload / 2 <= MAX_OPUS_FRAME_BYTES ? 2 * frameSamples : undefined;
    }
    if (code === 2) {
        const decoded = decodeOpusFrameLength(packet, 1);
        if (decoded === undefined) {
            return undefined;
        }
        const second = packet.length - decoded.next - decoded.length;
        return decoded.length >= 1 && decoded.length <= MAX_OPUS_FRAME_BYTES && second >= 1 && second <= MAX_OPUS_FRAME_BYTES
            ? 2 * frameSamples
            : undefined;
    }
    if (packet.length < 2) {
        return undefined;
    }
    const countByte = packet[1];
    const frames = countByte & 0x3f;
    if (frames < 1 || frames > 48 || frames * frameSamples > 5760) {
        return undefined;
    }
    let offset = 2;
    let paddingBytes = 0;
    if ((countByte & 0x40) !== 0) {
        for (;;) {
            if (offset >= packet.length) {
                return undefined;
            }
            const byte = packet[offset];
            offset += 1;
            paddingBytes += byte === 255 ? 254 : byte;
            if (byte < 255) {
                break;
            }
        }
    }
    const dataEnd = packet.length - paddingBytes;
    if (dataEnd < offset) {
        return undefined;
    }
    if ((countByte & 0x80) !== 0) {
        let lengthsSum = 0;
        for (let i = 0; i < frames - 1; i++) {
            const decoded = decodeOpusFrameLength(packet, offset);
            if (decoded === undefined || decoded.length < 1 || decoded.length > MAX_OPUS_FRAME_BYTES || decoded.next > dataEnd) {
                return undefined;
            }
            lengthsSum += decoded.length;
            offset = decoded.next;
        }
        const lastFrame = dataEnd - offset - lengthsSum;
        return lastFrame >= 1 && lastFrame <= MAX_OPUS_FRAME_BYTES ? frames * frameSamples : undefined;
    }
    const frameData = dataEnd - offset;
    return frameData >= frames && frameData % frames === 0 && frameData / frames <= MAX_OPUS_FRAME_BYTES ? frames * frameSamples : undefined;
};
/**
 * One self-delimiting Opus packet at `start` (the framing a
 * multistream packet uses for every stream but the last):
 * the last frame's length is written out too, so the next
 * stream's packet can be found — code 0 and 1 gain one
 * length field after the TOC byte, code 2 gains the second
 * frame's length, code 3 writes every frame length (VBR)
 * or one shared length (CBR) after the padding count.
 * Returns the packet's samples and the offset just past it,
 * or undefined when the bytes at `start` do not carry that
 * shape within the 1275-byte frame bound.
 */
const opusSelfDelimitingPacket = (packet, start) => {
    if (start >= packet.length) {
        return undefined;
    }
    const toc = packet[start];
    const code = toc & 0x03;
    const frameSamples = opusFrameSamples48k(toc >> 3);
    if (code === 0) {
        const decoded = decodeOpusFrameLength(packet, start + 1);
        // HB-1041 addendum 9: a self-delimiting length of zero
        // is the same zero-byte frame the plain code-0 branch
        // refuses — a multistream packet built on it proved a
        // duration no decoder could play.
        if (decoded === undefined || decoded.length < 1 || decoded.length > MAX_OPUS_FRAME_BYTES) {
            return undefined;
        }
        const next = decoded.next + decoded.length;
        return next <= packet.length ? { samples: frameSamples, next } : undefined;
    }
    if (code === 1) {
        const decoded = decodeOpusFrameLength(packet, start + 1);
        if (decoded === undefined || decoded.length < 1 || decoded.length > MAX_OPUS_FRAME_BYTES) {
            return undefined;
        }
        const next = decoded.next + 2 * decoded.length;
        return next <= packet.length ? { samples: 2 * frameSamples, next } : undefined;
    }
    if (code === 2) {
        const first = decodeOpusFrameLength(packet, start + 1);
        if (first === undefined || first.length < 1 || first.length > MAX_OPUS_FRAME_BYTES) {
            return undefined;
        }
        const second = decodeOpusFrameLength(packet, first.next);
        if (second === undefined || second.length < 1 || second.length > MAX_OPUS_FRAME_BYTES) {
            return undefined;
        }
        const next = second.next + first.length + second.length;
        return next <= packet.length ? { samples: 2 * frameSamples, next } : undefined;
    }
    if (start + 1 >= packet.length) {
        return undefined;
    }
    const countByte = packet[start + 1];
    const frames = countByte & 0x3f;
    if (frames < 1 || frames > 48 || frames * frameSamples > 5760) {
        return undefined;
    }
    let offset = start + 2;
    let paddingBytes = 0;
    if ((countByte & 0x40) !== 0) {
        for (;;) {
            if (offset >= packet.length) {
                return undefined;
            }
            const byte = packet[offset];
            offset += 1;
            paddingBytes += byte === 255 ? 254 : byte;
            if (byte < 255) {
                break;
            }
        }
    }
    if ((countByte & 0x80) !== 0) {
        let lengthsSum = 0;
        for (let i = 0; i < frames; i++) {
            const decoded = decodeOpusFrameLength(packet, offset);
            if (decoded === undefined || decoded.length < 1 || decoded.length > MAX_OPUS_FRAME_BYTES) {
                return undefined;
            }
            lengthsSum += decoded.length;
            offset = decoded.next;
        }
        const next = offset + lengthsSum + paddingBytes;
        return next <= packet.length ? { samples: frames * frameSamples, next } : undefined;
    }
    const decoded = decodeOpusFrameLength(packet, offset);
    if (decoded === undefined || decoded.length < 1 || decoded.length > MAX_OPUS_FRAME_BYTES) {
        return undefined;
    }
    const next = decoded.next + frames * decoded.length + paddingBytes;
    return next <= packet.length ? { samples: frames * frameSamples, next } : undefined;
};
/**
 * The sample count of one Ogg packet under a stream count
 * of `streams` (HB-801 addendum 8): a family-1 multistream
 * packet holds one Opus packet per stream, every stream
 * but the last self-delimiting, and every stream of the
 * packet lasts the same time — so the packet's duration
 * is the shared per-stream duration, and a packet whose
 * sub-packets do not split cleanly, disagree on duration,
 * or carry an over-long frame proves no duration at all.
 */
const opusMultistreamPacketSamples = (packet, streams) => {
    if (streams <= 1) {
        return opusPacketSamples(packet);
    }
    let offset = 0;
    let samples;
    for (let s = 0; s < streams - 1; s++) {
        const parsed = opusSelfDelimitingPacket(packet, offset);
        if (parsed === undefined || (samples !== undefined && parsed.samples !== samples)) {
            return undefined;
        }
        samples = parsed.samples;
        offset = parsed.next;
    }
    const last = opusPacketSamples(packet.subarray(offset));
    return last !== undefined && last === samples ? samples : undefined;
};
/**
 * Whether one audio packet is undecodable in the
 * HB-1041 addendum 10 sense: no decoder can read a
 * frame from it — a bare TOC, a zero-byte frame, or
 * frame structure truncated before any frame data.
 * A packet whose frames exist but break a bound
 * (a frame past 1275 bytes, a packet past the
 * 120 ms bound, uneven CBR division) proves no
 * duration yet stays part of a page-well-formed
 * stream, so it is not undecodable here.
 */
const opusPacketUndecodable = (packet) => {
    if (packet.length < 1) {
        return true;
    }
    const toc = packet[0];
    const code = toc & 0x03;
    const frameSamples = opusFrameSamples48k(toc >> 3);
    if (code === 0) {
        return packet.length - 1 === 0;
    }
    if (code === 1) {
        return packet.length - 1 < 2;
    }
    if (code === 2) {
        const decoded = decodeOpusFrameLength(packet, 1);
        if (decoded === undefined || decoded.length === 0) {
            return true;
        }
        if (decoded.length > MAX_OPUS_FRAME_BYTES) {
            return false;
        }
        const second = packet.length - decoded.next - decoded.length;
        return second <= 0;
    }
    if (packet.length < 2) {
        return true;
    }
    const countByte = packet[1];
    const frames = countByte & 0x3f;
    if (frames < 1) {
        return true;
    }
    if (frames > 48 || frames * frameSamples > 5760) {
        return false;
    }
    let offset = 2;
    let paddingBytes = 0;
    if ((countByte & 0x40) !== 0) {
        for (;;) {
            if (offset >= packet.length) {
                return true;
            }
            const byte = packet[offset];
            offset += 1;
            paddingBytes += byte === 255 ? 254 : byte;
            if (byte < 255) {
                break;
            }
        }
    }
    const dataEnd = packet.length - paddingBytes;
    if (dataEnd < offset) {
        return true;
    }
    if ((countByte & 0x80) !== 0) {
        let lengthsSum = 0;
        for (let i = 0; i < frames - 1; i++) {
            const decoded = decodeOpusFrameLength(packet, offset);
            if (decoded === undefined || decoded.length === 0) {
                return true;
            }
            if (decoded.length > MAX_OPUS_FRAME_BYTES) {
                return false;
            }
            if (decoded.next > dataEnd) {
                return true;
            }
            lengthsSum += decoded.length;
            offset = decoded.next;
        }
        const lastFrame = dataEnd - offset - lengthsSum;
        return lastFrame <= 0;
    }
    const frameData = dataEnd - offset;
    return frameData < frames;
};
/** The self-delimiting twin of opusPacketUndecodable: a zero or missing frame length is undecodable, an over-bound length is not. */
const opusSelfDelimitingPacketUndecodable = (packet, start) => {
    if (start >= packet.length) {
        return true;
    }
    const toc = packet[start];
    const code = toc & 0x03;
    const frameSamples = opusFrameSamples48k(toc >> 3);
    if (code === 0 || code === 1) {
        const decoded = decodeOpusFrameLength(packet, start + 1);
        if (decoded === undefined || decoded.length === 0) {
            return true;
        }
        if (decoded.length > MAX_OPUS_FRAME_BYTES) {
            return false;
        }
        return decoded.next + (code === 0 ? decoded.length : 2 * decoded.length) > packet.length;
    }
    if (code === 2) {
        const first = decodeOpusFrameLength(packet, start + 1);
        if (first === undefined || first.length === 0) {
            return true;
        }
        if (first.length > MAX_OPUS_FRAME_BYTES) {
            return false;
        }
        const second = decodeOpusFrameLength(packet, first.next);
        if (second === undefined || second.length === 0) {
            return true;
        }
        if (second.length > MAX_OPUS_FRAME_BYTES) {
            return false;
        }
        return second.next + first.length + second.length > packet.length;
    }
    if (start + 1 >= packet.length) {
        return true;
    }
    const countByte = packet[start + 1];
    const frames = countByte & 0x3f;
    if (frames < 1) {
        return true;
    }
    if (frames > 48 || frames * frameSamples > 5760) {
        return false;
    }
    let offset = start + 2;
    let paddingBytes = 0;
    if ((countByte & 0x40) !== 0) {
        for (;;) {
            if (offset >= packet.length) {
                return true;
            }
            const byte = packet[offset];
            offset += 1;
            paddingBytes += byte === 255 ? 254 : byte;
            if (byte < 255) {
                break;
            }
        }
    }
    if ((countByte & 0x80) !== 0) {
        let lengthsSum = 0;
        for (let i = 0; i < frames; i++) {
            const decoded = decodeOpusFrameLength(packet, offset);
            if (decoded === undefined || decoded.length === 0) {
                return true;
            }
            if (decoded.length > MAX_OPUS_FRAME_BYTES) {
                return false;
            }
            lengthsSum += decoded.length;
            offset = decoded.next;
        }
        return offset + lengthsSum + paddingBytes > packet.length;
    }
    const decoded = decodeOpusFrameLength(packet, offset);
    if (decoded === undefined || decoded.length === 0) {
        return true;
    }
    if (decoded.length > MAX_OPUS_FRAME_BYTES) {
        return false;
    }
    return decoded.next + frames * decoded.length + paddingBytes > packet.length;
};
/** Whether any stream of one Ogg packet is undecodable (opusPacketUndecodable under the head's stream count). */
const opusMultistreamPacketUndecodable = (packet, streams) => {
    if (streams <= 1) {
        return opusPacketUndecodable(packet);
    }
    let offset = 0;
    for (let s = 0; s < streams - 1; s++) {
        if (opusSelfDelimitingPacketUndecodable(packet, offset)) {
            return true;
        }
        const parsed = opusSelfDelimitingPacket(packet, offset);
        if (parsed === undefined) {
            return false;
        }
        offset = parsed.next;
    }
    return opusPacketUndecodable(packet.subarray(offset));
};
const concatBytes = (parts) => {
    let total = 0;
    for (const part of parts) {
        total += part.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
};
/** True when the page at `offset` carries the CRC its bytes compute to (the CRC field itself reads as zero). */
const oggPageCrcMatches = (bytes, offset, pageLength) => {
    let crc = 0;
    for (let i = 0; i < pageLength; i++) {
        const byte = i >= 22 && i < 26 ? 0 : bytes[offset + i];
        crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ byte]) >>> 0;
    }
    return crc === readUint32LE(bytes, offset + 22);
};
const parseOggOpusInternal = (input) => {
    // HB-837: a non-bytes input is refused structurally at the
    // boundary — null/undefined used to throw a raw TypeError
    // reading .length (mirrors the instanceof guard in
    // repacketizeOggOpusToCode3 below).
    const inputLength = isBytes(input) ? (0, safe_render_js_1.intrinsicByteLength)(input) : -1;
    if (!isBytes(input) || inputLength < 0) {
        fail('invalid-input', 'parseOggOpusPackets requires the OGG stream as bytes', {});
    }
    // fix2287 (HB-801 addendum 14): the definitive judgement
    // stands at this shared parse gate, before the intrinsic
    // copy would shed the field — each caller then takes its
    // own no-data verdict (zero packets here, an undefined
    // duration, repacketize's untouched copy), the verdict
    // error-only bytes already earn.
    if (hasDefinitiveRefusal(input)) {
        return { packets: [], serial: 0, preSkip: 0, complete: false, durationSamples: undefined, streamCount: 1 };
    }
    // fix2151 (HB-982 addendum 255): the cap binds before
    // the intrinsic copy below, charged by the true length.
    if (inputLength > MAX_OGG_OPUS_INPUT_BYTES) {
        fail('invalid-input', `parseOggOpusPackets input exceeds the limit of ${MAX_OGG_OPUS_INPUT_BYTES} bytes`, {
            limit: MAX_OGG_OPUS_INPUT_BYTES
        });
    }
    // HB-1004 addendum 93: walk one intrinsic copy — a valid
    // stream claiming a short length through a shadowed
    // property parsed as zero packets.
    const bytes = (0, safe_render_js_1.copyIntrinsicBytes)(input);
    const packets = [];
    let current = [];
    let offset = 0;
    let serial = 0;
    let preSkip = 0;
    // HB-801 addendum 3: the walk used to merge every page's
    // serial into one stream, read a truncated segment table
    // past the input end (fabricating zero-length ghost
    // packets), and emit an unterminated tail packet as if it
    // were whole. Any of those shapes marks the parse
    // incomplete and stops the walk at the last whole page.
    // HB-1004 addendum 270: a copy whose length disagrees
    // with the input's intrinsic length is not the input —
    // the walk may still read what landed, but the stream
    // is never complete on fabricated bytes.
    let complete = bytes.length === inputLength;
    let firstPage = true;
    // HB-801 addendum 4: shape state for the page walk — the
    // sequence the next page must carry, how many pages were
    // read, and whether an EOS page already closed the stream.
    let expectedSequence = 0;
    let pageCount = 0;
    let eosSeen = false;
    let lastPageEos = false;
    // HB-801 addendum 5: granule state — the last granule a
    // packet-completing page carried. Granules are signed
    // 64-bit sample positions; -1 marks a page completing
    // no packet.
    let lastGranule = 0n;
    // HB-982 addendum 96: packet allocation is capped —
    // zero-length segments close a packet each, so a page
    // of 255 zero segments minted 255 packet objects from
    // 282 bytes (~900x amplification). The cap keeps
    // retained packet objects within a small factor of
    // the input size; past it the stream is not complete
    // and the walk stops instead of allocating on.
    const maxPackets = 4096 + Math.floor(bytes.length / 8);
    // HB-1041 addendum 3: duration accounting for the granule
    // agreement — one record per audio-completing page (its
    // granule and the audio packet indices it completed).
    // The samples themselves are judged after the walk
    // (HB-801 addendum 8): a multistream packet's duration
    // depends on the OpusHead stream count, which the head
    // judgement below reads.
    const pageAudioRecords = [];
    // HB-801 addendum 9: the page each packet completed on,
    // for the header-organization judgement after the walk.
    const packetPages = [];
    while (offset + 27 <= bytes.length) {
        if (!startsWithAscii(bytes, offset, 'OggS')) {
            complete = false;
            break;
        }
        const pageSerial = readUint32LE(bytes, offset + 14);
        if (firstPage) {
            serial = pageSerial;
            firstPage = false;
        }
        else if (pageSerial !== serial) {
            complete = false;
            break;
        }
        // HB-801 addendum 4: the header shape is judged before
        // the page's packets are trusted as a complete stream —
        // version 0, the next sequence in a gapless run from
        // zero, BOS on the first page and nowhere else, a
        // continuation flag exactly when the previous page left
        // a packet unterminated, and no page after an EOS page.
        // A failing page still parses (the packets are the
        // caller's to judge), but the stream is not complete.
        const headerType = bytes[offset + 5];
        const sequence = readUint32LE(bytes, offset + 18);
        if (bytes[offset + 4] !== 0 || sequence !== expectedSequence) {
            complete = false;
        }
        expectedSequence = (sequence + 1) >>> 0;
        const isBos = (headerType & 0x02) !== 0;
        const isEos = (headerType & 0x04) !== 0;
        if ((pageCount === 0 ? !isBos : isBos) || ((headerType & 0x01) !== 0) !== (current.length > 0) || eosSeen) {
            complete = false;
        }
        // HB-801 addendum 5: only three header-type bits are
        // defined (continuation, BOS, EOS) — a reserved bit
        // set is not a page shape any decoder accepts.
        if ((headerType & ~0x07) !== 0) {
            complete = false;
        }
        // HB-801 addendum 5: the granule is judged with the
        // page's completions below (the segment table
        // decides what this page completes).
        const granule = new DataView(bytes.buffer, bytes.byteOffset + offset + 6, 8).getBigInt64(0, true);
        if (granule < -1n || (pageCount === 0 && granule !== 0n)) {
            complete = false;
        }
        if (isEos) {
            eosSeen = true;
        }
        lastPageEos = isEos;
        pageCount += 1;
        const segmentCount = bytes[offset + 26];
        const segmentTableStart = offset + 27;
        if (segmentTableStart + segmentCount > bytes.length) {
            complete = false;
            break;
        }
        // HB-801 addendum 4: the page CRC is verified over the
        // whole page once its length is known to fit — a page
        // whose bytes no longer compute to the stored CRC is
        // transmission damage, not a complete stream.
        let pageDataLength = 0;
        for (let s = 0; s < segmentCount; s++) {
            pageDataLength += bytes[segmentTableStart + s];
        }
        const pageLength = 27 + segmentCount + pageDataLength;
        if (offset + pageLength <= bytes.length && !oggPageCrcMatches(bytes, offset, pageLength)) {
            complete = false;
        }
        // HB-801 addendum 5: the granule is the sample
        // position of the last packet this page completes.
        // A page completing no packet carries -1; a page
        // completing only the header packets carries 0; a
        // page completing audio advances past the previous
        // completing page's granule. A decreasing, stuck,
        // or misplaced granule regrouped into a stream
        // whose duration no decoder agrees with.
        let completions = 0;
        for (let s = 0; s < segmentCount; s++) {
            if (bytes[segmentTableStart + s] < 255) {
                completions += 1;
            }
        }
        const completesAudio = packets.length + completions > 2;
        if (granule === -1n) {
            if (completions > 0) {
                complete = false;
            }
        }
        else if (granule >= 0n) {
            if (completions === 0 && pageCount > 1) {
                complete = false;
            }
            if (granule < lastGranule || (completesAudio && granule <= lastGranule) || (!completesAudio && granule !== 0n)) {
                complete = false;
            }
            if (completions > 0) {
                lastGranule = granule;
            }
        }
        let dataOffset = segmentTableStart + segmentCount;
        let pageWhole = true;
        const packetsBeforePage = packets.length;
        for (let s = 0; s < segmentCount; s++) {
            const segmentLength = bytes[segmentTableStart + s];
            if (dataOffset + segmentLength > bytes.length) {
                pageWhole = false;
                break;
            }
            current.push(bytes.subarray(dataOffset, dataOffset + segmentLength));
            dataOffset += segmentLength;
            if (segmentLength < 255) {
                // HB-982 addendum 96: the packet cap is
                // judged before the allocation it bounds.
                if (packets.length >= maxPackets) {
                    complete = false;
                    pageWhole = false;
                    break;
                }
                packets.push(concatBytes(current));
                packetPages.push(pageCount - 1);
                current = [];
            }
        }
        if (!pageWhole) {
            complete = false;
            break;
        }
        // HB-1041 addendum 3: record the audio packets this
        // page completed against its granule — the samples
        // are judged after the walk, once the OpusHead
        // stream count is known (HB-801 addendum 8).
        const audioIndices = [];
        for (let p = packetsBeforePage; p < packets.length; p++) {
            if (p >= 2) {
                audioIndices.push(p);
            }
        }
        if (audioIndices.length > 0) {
            pageAudioRecords.push({ granule, indices: audioIndices });
        }
        offset = dataOffset;
    }
    if (offset !== bytes.length || current.length > 0) {
        complete = false;
    }
    // HB-801 addendum 4: a stream of pages ends with exactly
    // one EOS, on its last page — a missing EOS is a stream
    // that never finished, however whole its packets look.
    // (An empty input reads no page and keeps its established
    // complete verdict.)
    if (pageCount > 0 && !lastPageEos) {
        complete = false;
    }
    // fix1271 (HB-801 addendum 13): pages that carry no
    // packet at all hold no OpusHead — not an Opus stream
    // (addendum 9), however clean the page walk was. The
    // header-organization checks below are gated on
    // packets existing, so a zero-packet page used to
    // slip past every one of them. An empty input reads
    // no page and keeps its established verdict.
    if (pageCount > 0 && packets.length === 0) {
        complete = false;
    }
    // HB-801 addendum 9: the header organization is judged,
    // not only the header contents — a stream whose first
    // packet is not an OpusHead is not an Opus stream at
    // all, the OpusHead sits alone on the first page, and
    // the OpusTags packet ends its page. A non-Opus stream
    // and misplaced headers used to parse complete with a
    // proven duration.
    if (packets.length > 0 && (packetPages[0] !== 0 || (packets.length > 1 && packetPages[1] === 0))) {
        complete = false;
    }
    if (packets.length > 2 && packetPages[2] === packetPages[1]) {
        complete = false;
    }
    let streamCount = 1;
    const head = packets[0];
    if (head !== undefined && !startsWithAscii(head, 0, 'OpusHead')) {
        complete = false;
    }
    if (head !== undefined && startsWithAscii(head, 0, 'OpusHead')) {
        // HB-801 addendum 4: an OpusHead is at least 19 bytes —
        // a shorter packet wearing the magic is a truncated
        // header, and its pre-skip bytes are not a readable
        // pre-skip either.
        if (head.length < 19) {
            complete = false;
        }
        else {
            preSkip = head[10] | (head[11] << 8);
            // HB-801 addendum 5: the identification header
            // names its version and channel count — a
            // version other than 1 or a channel count of
            // 0 is a header no decoder can open, however
            // whole its pages look.
            if (head[8] !== 1 || head[9] === 0) {
                complete = false;
            }
            else {
                // HB-801 addendum 6: the mapping family
                // (head[18]) binds the channel count and
                // the header length (RFC 7845 section
                // 5.1) — family 0 names at most 2
                // channels, family 1 carries a stream
                // count, a coupled count and one mapping
                // byte per channel past the 19-byte base,
                // and any other family is a header no
                // decoder can open. A truncated family-1
                // table read as complete and was regrouped
                // into a stream carrying the illegal
                // header.
                const channels = head[9];
                const family = head[18];
                if (family === 0) {
                    if (channels > 2) {
                        complete = false;
                    }
                }
                else if (family === 1) {
                    // HB-801 addendum 10: family 1 binds the
                    // channel count to 1-8 and the decoded
                    // channel count (streams + coupled) to
                    // at most 255 — headers past those
                    // bounds name a layout no decoder can
                    // open, however whole their pages look.
                    if (channels > 8 || head.length < 19 + 2 + channels) {
                        complete = false;
                    }
                    else {
                        const streams = head[19];
                        const coupled = head[20];
                        if (streams < 1 || coupled > streams || streams + coupled > 255) {
                            complete = false;
                        }
                        else {
                            streamCount = streams;
                            const decodedChannels = streams + coupled;
                            for (let c = 0; c < channels; c++) {
                                const mapped = head[21 + c];
                                if (mapped !== 255 && mapped >= decodedChannels) {
                                    complete = false;
                                    break;
                                }
                            }
                        }
                    }
                }
                else {
                    complete = false;
                }
            }
        }
    }
    // HB-801 addendum 5: the comment header's own lengths
    // are judged — a vendor length running past the
    // packet (or a comment count/length doing the same)
    // is a truncated header wearing the magic.
    const tags = packets[1];
    if (packets.length > 0 && (tags === undefined || !startsWithAscii(tags, 0, 'OpusTags'))) {
        // HB-801 addendum 9: the second packet of an Opus
        // stream is its comment header — a stream missing
        // it, or wearing other bytes there, has no complete
        // header organization.
        complete = false;
    }
    if (tags !== undefined && startsWithAscii(tags, 0, 'OpusTags')) {
        if (!opusTagsShapeFits(tags)) {
            complete = false;
        }
    }
    // HB-1041 addendum 3: the duration is provable only when
    // the final granule agrees with preSkip + the TOC
    // samples — it may fall short only inside the final
    // packet (end trimming), and may never pass the TOC
    // total. The playable duration is then the final
    // granule's own sample count, not the TOC claim alone: a
    // granule advancing 1 sample for a 960-sample packet
    // used to probe as the full 960, and a granule past the
    // TOC total claimed samples no packet carries.
    // Intermediate granules keep the page walk's own
    // monotonic judgement above; they cannot raise the
    // duration past the final granule this check binds.
    // HB-801 addendum 8: judge each audio packet under the
    // head's stream count — a multistream packet proves the
    // shared per-stream duration only when its sub-packets
    // split cleanly and agree.
    let audioSamplesTotal = 0;
    let audioStructureOk = true;
    let audioUndecodable = false;
    const audioGranuleChecks = [];
    for (const record of pageAudioRecords) {
        let lastPacketSamples = 0;
        for (const index of record.indices) {
            const samples = opusMultistreamPacketSamples(packets[index], streamCount);
            if (samples === undefined) {
                audioStructureOk = false;
                if (opusMultistreamPacketUndecodable(packets[index], streamCount)) {
                    audioUndecodable = true;
                }
            }
            else {
                audioSamplesTotal += samples;
                lastPacketSamples = samples;
            }
        }
        audioGranuleChecks.push({ granule: record.granule, cumulative: audioSamplesTotal, lastPacketSamples });
    }
    // fix1269 (HB-1041 addendum 10): an audio packet no
    // decoder can read (TOC-only, zero-byte frames) is
    // not part of a whole verified stream — it fells
    // `complete` itself. Gating the granule judgement
    // on structure alone let an undecodable packet skip
    // every granule check and still parse complete,
    // while the same granule beside a decodable packet
    // felled the verdict. A packet whose frames exist
    // but break a bound (past 1275 bytes, past the
    // 120 ms packet bound) proves no duration while
    // its pages stay well-formed, so only the
    // undecodable class fells the verdict.
    if (audioUndecodable) {
        complete = false;
    }
    let durationSamples;
    if (complete && audioStructureOk && packets.length >= 3 && audioGranuleChecks.length > 0) {
        // HB-1041 addendum 5: every intermediate granule is
        // judged, not only the last — a granule is the end
        // position of the last packet completed on its page,
        // so mid-stream it must equal preSkip + cumulative
        // exactly (end trimming is lawful only inside the
        // final packet). An overshoot or undershoot that
        // later pages merely carry monotonically used to
        // pass as a complete stream with a proven duration.
        let granulesAgree = true;
        for (let i = 0; i < audioGranuleChecks.length - 1; i++) {
            const check = audioGranuleChecks[i];
            if (check.granule !== BigInt(preSkip + check.cumulative)) {
                granulesAgree = false;
                break;
            }
        }
        if (!granulesAgree) {
            complete = false;
        }
        else {
            const last = audioGranuleChecks[audioGranuleChecks.length - 1];
            const expected = BigInt(preSkip + last.cumulative);
            if (last.granule <= expected && last.granule > expected - BigInt(last.lastPacketSamples)) {
                const playable = Number(last.granule - BigInt(preSkip));
                durationSamples = playable > 0 ? playable : undefined;
            }
            else {
                // HB-1041 addendum 7: the final granule is
                // judged like the intermediate ones — an
                // overshoot past the TOC total, or an
                // undershoot reaching before the final
                // packet, is a stream whose granules no
                // decoder agrees with, not a complete
                // stream that merely proves no duration.
                complete = false;
            }
        }
    }
    return { packets, serial, preSkip, complete, durationSamples, streamCount };
};
const parseOggOpusPackets = (input) => {
    const { packets, serial, preSkip, complete } = parseOggOpusInternal(input);
    return { packets, serial, preSkip, complete };
};
exports.parseOggOpusPackets = parseOggOpusPackets;
/** Whether an OpusTags packet's vendor/comment lengths fit inside the packet (HB-801 addendum 5). */
const opusTagsShapeFits = (tags) => {
    if (tags.length < 12) {
        return false;
    }
    const vendorLength = readUint32LE(tags, 8);
    let offset = 12 + vendorLength;
    if (offset + 4 > tags.length) {
        return false;
    }
    const commentCount = readUint32LE(tags, offset);
    offset += 4;
    // The count is peer-shaped: each comment needs at
    // least its 4-byte length, so a count the remaining
    // bytes cannot hold fails before the walk.
    if (commentCount > Math.floor((tags.length - offset) / 4)) {
        return false;
    }
    for (let i = 0; i < commentCount; i++) {
        const commentLength = readUint32LE(tags, offset);
        offset += 4 + commentLength;
        if (offset > tags.length) {
            return false;
        }
    }
    return true;
};
/**
 * The stream's audio duration in 48 kHz samples (HB-1041
 * addenda 2 + 3): each audio packet's frame structure must
 * carry the frames its TOC claims, and the page granules
 * must agree with preSkip + the TOC samples, so the count
 * is the final granule's playable samples — undefined when
 * the bytes are not a complete Ogg/Opus stream carrying
 * audio. The sound
 * sticker surface probes its audio with this instead of
 * stamping a caller-claimed duration onto unexamined
 * bytes.
 */
const oggOpusDurationSamples = (input) => {
    const { packets, complete, durationSamples } = parseOggOpusInternal(input);
    const head = packets[0];
    const tags = packets[1];
    if (!complete ||
        packets.length < 3 ||
        head === undefined ||
        !startsWithAscii(head, 0, 'OpusHead') ||
        tags === undefined ||
        !startsWithAscii(tags, 0, 'OpusTags')) {
        return undefined;
    }
    // HB-1041 addendum 3: the sample count comes from the
    // parse's structure-and-granule accounting, not from
    // TOC frame counts trusted at face value — a forged
    // code-3 stub claiming 48 frames probed as 0,96 s of
    // audio that no decoder could play.
    return durationSamples;
};
exports.oggOpusDurationSamples = oggOpusDurationSamples;
// ---- code-3 packet construction -----------------------------------------------------
/** Opus frame-length encoding: one byte below 252, else the two-byte form. */
const encodeOpusFrameLength = (length) => {
    if (length < 252) {
        return [length];
    }
    const first = 252 + (length % 4);
    return [first, Math.floor((length - first) / 4)];
};
/**
 * Largest frame-data length the two-byte code-3 length form can
 * represent: 255 + 4 * 255 (HB-801 add. 1) — the same bound
 * every Opus frame carries (HB-1041 addendum 8).
 */
const MAX_CODE3_FRAME_DATA = MAX_OPUS_FRAME_BYTES;
/** Largest segment count one page header can carry (the count field is a single byte). */
const MAX_SEGMENTS_PER_PAGE = 255;
const buildOggPage = (headerType, granule, serial, sequence, packet) => {
    const segments = [];
    let remaining = packet.length;
    while (remaining >= 255) {
        segments.push(255);
        remaining -= 255;
    }
    segments.push(remaining);
    // HB-801: a packet needing more than 255 segments cannot fit
    // one page — the segment count is a single byte, so writing it
    // truncated the count mod 256 and corrupted the page (a 70 KB
    // frame emerged with a nonsense length). Such a packet is
    // split across pages instead: continuation pages (header type
    // 0x01) carry granule -1 because no packet completes there,
    // and only the page that completes the packet carries the
    // granule and any end-of-stream flag.
    const pages = [];
    let segmentOffset = 0;
    let dataOffset = 0;
    let pageIndex = 0;
    while (segmentOffset < segments.length) {
        const pageSegments = segments.slice(segmentOffset, segmentOffset + MAX_SEGMENTS_PER_PAGE);
        const completes = segmentOffset + pageSegments.length >= segments.length;
        const pageDataLength = pageSegments.reduce((sum, length) => sum + length, 0);
        const pageHeaderType = pageIndex === 0 ? (headerType & ~0x04) | (completes ? headerType & 0x04 : 0) : 0x01 | (completes ? headerType & 0x04 : 0);
        const page = new Uint8Array(27 + pageSegments.length + pageDataLength);
        page[0] = 0x4f; // 'O'
        page[1] = 0x67; // 'g'
        page[2] = 0x67; // 'g'
        page[3] = 0x53; // 'S'
        page[4] = 0;
        page[5] = pageHeaderType;
        const granuleView = new DataView(page.buffer, page.byteOffset, page.byteLength);
        granuleView.setBigUint64(6, BigInt(completes ? granule : -1), true);
        granuleView.setUint32(14, serial >>> 0, true);
        granuleView.setUint32(18, (sequence + pageIndex) >>> 0, true);
        page[26] = pageSegments.length;
        for (let i = 0; i < pageSegments.length; i++) {
            page[27 + i] = pageSegments[i];
        }
        page.set(packet.subarray(dataOffset, dataOffset + pageDataLength), 27 + pageSegments.length);
        // The CRC covers the whole page with its own field zeroed, so it is
        // computed last, over the assembled page, and written at offset 22.
        granuleView.setUint32(22, oggPageCrc(page), true);
        pages.push(page);
        segmentOffset += pageSegments.length;
        dataOffset += pageDataLength;
        pageIndex += 1;
    }
    return pages;
};
/**
 * Regroup the single-frame ("code 0") Opus packets of an OGG/Opus
 * stream into multi-frame ("code 3") packets — by default 3 frames
 * (3x20 ms = 60 ms) per packet, the packetization the recorded fact
 * describes for native voice notes. Returns the input untouched when
 * it is not an OGG/Opus stream of code-0 packets.
 */
const repacketizeOggOpusToCode3 = (input, framesPerPacket = 3) => {
    // Guard against a non-terminating loop / invalid Opus frame count
    // (recorded bound: the per-packet frame count is at most 48).
    if (!Number.isInteger(framesPerPacket) || framesPerPacket < 1 || framesPerPacket > 48) {
        // HB-982 addendum 180: the rejected value echoes
        // capped — a 100k-char framesPerPacket rode
        // whole into the message and the context.
        const echoedFrames = (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(framesPerPacket), 512);
        fail('invalid-frames-per-packet', `framesPerPacket must be an integer between 1 and 48, got ${echoedFrames}`, {
            framesPerPacket: echoedFrames
        });
    }
    // fix2151 (HB-982 addendum 255): the magic is judged
    // from an intrinsic view — the whole input used to be
    // copied just to read four bytes, and a non-Ogg input
    // was then copied again for the untouched return. An
    // input past the reader cap keeps the untouched
    // promise without entering the parse at all.
    const inputView = isBytes(input) ? (0, safe_render_js_1.intrinsicBytesView)(input) : undefined;
    if (inputView === undefined ||
        (0, safe_render_js_1.intrinsicByteLength)(input) < 4 ||
        (0, safe_render_js_1.intrinsicByteLength)(input) > MAX_OGG_OPUS_INPUT_BYTES ||
        !startsWithAscii(inputView, 0, 'OggS')) {
        // HB-801 addendum 12: untouched means byte for
        // byte, not the caller's own buffer — a host
        // writing into the result must not rewrite
        // its input through the alias.
        return isBytes(input) ? (0, safe_render_js_1.copyIntrinsicBytes)(input) : input;
    }
    const { packets, serial, preSkip, complete, streamCount, durationSamples } = parseOggOpusInternal(input);
    const head = packets[0];
    // HB-801 addendum 3: the second packet was written back as
    // the tags page on assumption — a stream whose second
    // packet is audio lost that packet and gained a relabelled
    // one. Only a complete single-serial stream whose second
    // packet really is OpusTags is regrouped; anything else
    // keeps the untouched promise.
    const tags = packets[1];
    if (!complete ||
        packets.length < 3 ||
        head === undefined ||
        !startsWithAscii(head, 0, 'OpusHead') ||
        tags === undefined ||
        !startsWithAscii(tags, 0, 'OpusTags')) {
        return (0, safe_render_js_1.copyIntrinsicBytes)(input);
    }
    // HB-801 addendum 8: a multistream packet holds one
    // self-delimiting Opus packet per stream — regrouping
    // read the whole packet as one code-0 frame and minted
    // a corrupt code-3 packet stamped as a successful
    // regroup. Like a non-code-0 stream, a multistream
    // stream keeps the untouched promise.
    if (streamCount > 1) {
        return (0, safe_render_js_1.copyIntrinsicBytes)(input);
    }
    const audioPackets = packets.slice(2);
    // Only a stream of single-frame (code 0) packets is regrouped;
    // anything else (already code 3, or code 1/2 with a different
    // layout) is left untouched rather than misread.
    if (audioPackets.length === 0 || audioPackets.some((packet) => packet.length < 1 || (packet[0] & 0x03) !== 0)) {
        return (0, safe_render_js_1.copyIntrinsicBytes)(input);
    }
    const frames = audioPackets.map((packet) => ({
        configStereo: packet[0] >> 2,
        samples: opusFrameSamples48k(packet[0] >> 3),
        data: packet.subarray(1)
    }));
    // HB-801 add. 1: a frame longer than the two-byte length form
    // can represent had its second length byte truncated mod 256
    // by the packet's Uint8Array construction, so the regrouped
    // packet's frame boundaries decoded wrong while looking like
    // a valid stream. Like a non-code-0 stream, such a stream is
    // returned untouched rather than mis-encoded.
    if (frames.some((frame) => frame.data.length > MAX_CODE3_FRAME_DATA)) {
        return (0, safe_render_js_1.copyIntrinsicBytes)(input);
    }
    // HB-801 addendum 7: a TOC-only code-0 packet carries a
    // zero-byte frame — regrouping it minted a code-3 packet
    // whose empty frame no decoder can open, while the parse
    // still reported a complete stream. Like the over-length
    // frame above, such a stream keeps the untouched promise.
    if (frames.some((frame) => frame.data.length === 0)) {
        return (0, safe_render_js_1.copyIntrinsicBytes)(input);
    }
    const pages = [];
    let sequence = 0;
    const headPages = buildOggPage(0x02, 0, serial, sequence, packets[0]);
    pages.push(...headPages);
    sequence += headPages.length;
    const tagsPages = buildOggPage(0x00, 0, serial, sequence, packets[1]);
    pages.push(...tagsPages);
    sequence += tagsPages.length;
    let samplesDone = 0;
    let index = 0;
    while (index < frames.length) {
        // A code-3 packet holds frames of one configuration only; the
        // encoder may switch configuration between frames, so a group
        // closes at the first frame whose configuration differs.
        // HB-801 addendum 2: an Opus packet carries at most
        // 120 ms (5760 samples at 48 kHz) — the group also
        // closes before a frame that would pass that bound
        // (3x60 ms grouped into a 180 ms packet, 48x20 ms into
        // a 960 ms one, both undecodable as one packet).
        const configStereo = frames[index].configStereo;
        const group = [];
        let groupSamples = 0;
        while (index < frames.length &&
            group.length < framesPerPacket &&
            frames[index].configStereo === configStereo &&
            groupSamples + frames[index].samples <= 5760) {
            group.push(frames[index].data);
            groupSamples += frames[index].samples;
            samplesDone += frames[index].samples;
            index += 1;
        }
        const toc = ((configStereo << 2) | 3) & 0xff;
        const frameCountByte = (0x80 | group.length) & 0xff; // VBR, no padding, frame count
        const lengths = [];
        for (let k = 0; k < group.length - 1; k++) {
            lengths.push(...encodeOpusFrameLength(group[k].length));
        }
        const packet = concatBytes([new Uint8Array([toc, frameCountByte, ...lengths]), ...group]);
        // HB-801 addendum 11: the final page keeps the
        // stream's end-trimming — its granule is the
        // original final granule (preSkip + the playable
        // duration the parse agreed), never past the
        // regrouped cumulative count. Stamping the raw
        // cumulative expanded a trimmed stream's
        // duration to the full TOC total.
        const isFinalGroup = index >= frames.length;
        const granule = isFinalGroup && durationSamples !== undefined
            ? Math.min(preSkip + samplesDone, preSkip + durationSamples)
            : preSkip + samplesDone;
        const audioPages = buildOggPage(isFinalGroup ? 0x04 : 0x00, granule, serial, sequence, packet);
        pages.push(...audioPages);
        sequence += audioPages.length;
    }
    return concatBytes(pages);
};
exports.repacketizeOggOpusToCode3 = repacketizeOggOpusToCode3;
//# sourceMappingURL=ogg-opus.js.map