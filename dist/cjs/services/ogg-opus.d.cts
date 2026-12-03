export interface OggOpusParse {
    /** The stream's packets, in page order (OpusHead first on a well-formed stream). */
    packets: Uint8Array[];
    /** Stream serial number from the last page read. */
    serial: number;
    /** OpusHead pre-skip (samples), 0 when no readable OpusHead leads the stream. */
    preSkip: number;
}
/**
 * Split an OGG stream into its packets: walk the pages ('OggS'
 * capture pattern, segment table at byte 26 of each page header),
 * closing a packet at every segment shorter than 255. Reads are
 * bounded by the input length — a truncated tail segment yields a
 * truncated final packet instead of an overrun, and a non-Ogg offset
 * simply ends the walk.
 */
export declare const parseOggOpusPackets: (input: Uint8Array) => OggOpusParse;
/**
 * Regroup the single-frame ("code 0") Opus packets of an OGG/Opus
 * stream into multi-frame ("code 3") packets — by default 3 frames
 * (3x20 ms = 60 ms) per packet, the packetization the recorded fact
 * describes for native voice notes. Returns the input untouched when
 * it is not an OGG/Opus stream of code-0 packets.
 */
export declare const repacketizeOggOpusToCode3: (input: Uint8Array, framesPerPacket?: number) => Uint8Array;
//# sourceMappingURL=ogg-opus.d.ts.map