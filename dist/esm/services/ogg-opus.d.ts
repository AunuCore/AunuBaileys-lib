export interface OggOpusParse {
    /** The stream's packets, in page order (OpusHead first on a well-formed stream). */
    packets: Uint8Array[];
    /** Stream serial number from the last page read. */
    serial: number;
    /** OpusHead pre-skip (samples), 0 when no readable OpusHead leads the stream. */
    preSkip: number;
    /**
     * HB-801 addendum 3: true only when the walk consumed one
     * well-formed stream whole — every page carried the first
     * page's serial, every segment table and segment fit the
     * input, and no packet was left unterminated. A multiplexed
     * or truncated stream parses its complete prefix packets
     * but is not complete, so regrouping leaves it untouched.
     * HB-801 addendum 4: the page shape is judged too — each
     * page's CRC, a gapless page sequence from zero, BOS on
     * the first page only, a single EOS on the last page, a
     * continuation flag exactly when a packet continues, the
     * version byte, and an OpusHead of at least 19 bytes. A
     * stream failing any of those is not complete either, so
     * transmission damage is never regrouped into a stream
     * that merely looks valid.
     */
    complete: boolean;
}
export declare const parseOggOpusPackets: (input: Uint8Array) => OggOpusParse;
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
export declare const oggOpusDurationSamples: (input: Uint8Array) => number | undefined;
/**
 * Regroup the single-frame ("code 0") Opus packets of an OGG/Opus
 * stream into multi-frame ("code 3") packets — by default 3 frames
 * (3x20 ms = 60 ms) per packet, the packetization the recorded fact
 * describes for native voice notes. Returns the input untouched when
 * it is not an OGG/Opus stream of code-0 packets.
 */
export declare const repacketizeOggOpusToCode3: (input: Uint8Array, framesPerPacket?: number) => Uint8Array;
//# sourceMappingURL=ogg-opus.d.ts.map