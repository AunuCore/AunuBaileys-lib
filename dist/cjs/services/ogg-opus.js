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
exports.repacketizeOggOpusToCode3 = exports.parseOggOpusPackets = void 0;
const errors_js_1 = require("../kernel/errors.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`media/${code}`, message, context);
};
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
/**
 * Split an OGG stream into its packets: walk the pages ('OggS'
 * capture pattern, segment table at byte 26 of each page header),
 * closing a packet at every segment shorter than 255. Reads are
 * bounded by the input length — a truncated tail segment yields a
 * truncated final packet instead of an overrun, and a non-Ogg offset
 * simply ends the walk.
 */
const parseOggOpusPackets = (input) => {
    // HB-837: a non-bytes input is refused structurally at the
    // boundary — null/undefined used to throw a raw TypeError
    // reading .length (mirrors the instanceof guard in
    // repacketizeOggOpusToCode3 below).
    if (!(input instanceof Uint8Array)) {
        fail('invalid-input', 'parseOggOpusPackets requires the OGG stream as bytes', {});
    }
    const packets = [];
    let current = [];
    let offset = 0;
    let serial = 0;
    let preSkip = 0;
    while (offset + 27 <= input.length) {
        if (!startsWithAscii(input, offset, 'OggS')) {
            break;
        }
        serial = readUint32LE(input, offset + 14);
        const segmentCount = input[offset + 26];
        const segmentTableStart = offset + 27;
        let dataOffset = segmentTableStart + segmentCount;
        for (let s = 0; s < segmentCount; s++) {
            const segmentLength = input[segmentTableStart + s];
            current.push(input.subarray(dataOffset, Math.min(dataOffset + segmentLength, input.length)));
            dataOffset += segmentLength;
            if (segmentLength < 255) {
                packets.push(concatBytes(current));
                current = [];
            }
        }
        offset = dataOffset;
    }
    if (current.length > 0) {
        packets.push(concatBytes(current));
    }
    const head = packets[0];
    if (head !== undefined && head.length >= 12 && startsWithAscii(head, 0, 'OpusHead')) {
        preSkip = head[10] | (head[11] << 8);
    }
    return { packets, serial, preSkip };
};
exports.parseOggOpusPackets = parseOggOpusPackets;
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
 * represent: 255 + 4 * 255 (HB-801 add. 1).
 */
const MAX_CODE3_FRAME_DATA = 1275;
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
        fail('invalid-frames-per-packet', `framesPerPacket must be an integer between 1 and 48, got ${String(framesPerPacket)}`, {
            framesPerPacket
        });
    }
    if (!(input instanceof Uint8Array) || input.length < 4 || !startsWithAscii(input, 0, 'OggS')) {
        return input;
    }
    const { packets, serial, preSkip } = (0, exports.parseOggOpusPackets)(input);
    const head = packets[0];
    if (packets.length < 3 || head === undefined || !startsWithAscii(head, 0, 'OpusHead')) {
        return input;
    }
    const audioPackets = packets.slice(2);
    // Only a stream of single-frame (code 0) packets is regrouped;
    // anything else (already code 3, or code 1/2 with a different
    // layout) is left untouched rather than misread.
    if (audioPackets.length === 0 || audioPackets.some((packet) => packet.length < 1 || (packet[0] & 0x03) !== 0)) {
        return input;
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
        return input;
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
        const configStereo = frames[index].configStereo;
        const group = [];
        while (index < frames.length && group.length < framesPerPacket && frames[index].configStereo === configStereo) {
            group.push(frames[index].data);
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
        const audioPages = buildOggPage(index >= frames.length ? 0x04 : 0x00, preSkip + samplesDone, serial, sequence, packet);
        pages.push(...audioPages);
        sequence += audioPages.length;
    }
    return concatBytes(pages);
};
exports.repacketizeOggOpusToCode3 = repacketizeOggOpusToCode3;
//# sourceMappingURL=ogg-opus.js.map