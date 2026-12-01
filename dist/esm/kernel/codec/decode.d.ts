import type { BinaryNode } from './node.js';
/** Deepest node nesting accepted from the wire. Legitimate stanzas nest far shallower. */
export declare const MAX_NODE_DEPTH = 512;
/**
 * Largest total node count accepted in one decoded frame (HB-645).
 * The depth cap alone does not bound breadth: a flat frame can carry
 * millions of sibling nodes and exhaust memory while staying shallow.
 * Legitimate stanzas — including full participant lists and history
 * batches — stay orders of magnitude below this.
 */
export declare const MAX_TOTAL_NODES = 100000;
/** Largest accepted decompressed stanza size (128 MiB). */
export declare const MAX_DECOMPRESSED_SIZE: number;
/**
 * Decode a wire frame into a node. The frame starts with a flag byte;
 * when its compression bit is set the remainder is zlib-inflated first.
 */
export declare const decodeNode: (frame: Uint8Array) => BinaryNode;
//# sourceMappingURL=decode.d.ts.map