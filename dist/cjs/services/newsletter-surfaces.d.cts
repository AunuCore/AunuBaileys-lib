export type NewsletterSurfaceEvidence = 'derived' | 'donor-claimed-live';
export interface UnallocatedNewsletterSurface {
    /** Allocation status: every surface here is deferred until its wire facts are recorded. */
    status: 'deferred';
    /** Evidence grade of the donor recording behind the surface. */
    evidence: NewsletterSurfaceEvidence;
    /** What bundle/live recording is still owed before implementation. */
    recordingOwed: string;
}
export declare const UNALLOCATED_NEWSLETTER_SURFACES: Readonly<Record<string, UnallocatedNewsletterSurface>>;
/** The allocation status of a named surface, or undefined when the name is not a registered surface. */
export declare const newsletterSurfaceStatus: (name: string) => "deferred" | undefined;
/**
 * Refuse a surface that is not allocated: the structured
 * verdict a host gets instead of a fabricated wire shape.
 * Every registered surface is deferred today, so this
 * always throws — the throw is the allocation, stated
 * honestly, until a surface is recorded and implemented.
 */
export declare const assertNewsletterSurfaceAllocated: (name: string) => never;
//# sourceMappingURL=newsletter-surfaces.d.ts.map