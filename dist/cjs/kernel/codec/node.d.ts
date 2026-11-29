/** A node in the binary stanza tree. */
export interface BinaryNode {
    tag: string;
    attrs: Record<string, string>;
    content?: string | Uint8Array | BinaryNode[];
}
//# sourceMappingURL=node.d.ts.map