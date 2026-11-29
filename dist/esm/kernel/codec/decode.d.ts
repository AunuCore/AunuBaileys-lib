import type { BinaryNode } from './node.js';
/** Deepest node nesting accepted from the wire. Legitimate stanzas nest far shallower. */
export declare const MAX_NODE_DEPTH = 512;
/** Largest accepted decompressed stanza size (128 MiB). */
export declare const MAX_DECOMPRESSED_SIZE: number;
/**
 * Decode a wire frame into a node. The frame starts with a flag byte;
 * when its compression bit is set the remainder is zlib-inflated first.
 */
export declare const decodeNode: (frame: Uint8Array) => BinaryNode;
//# sourceMappingURL=decode.d.ts.map