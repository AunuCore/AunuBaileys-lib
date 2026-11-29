import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface CatalogProduct {
    id: string;
    name?: string;
    description?: string;
    retailerId?: string;
    url?: string;
    currency?: string;
    price?: number;
    isHidden: boolean;
    imageUrls: string[];
    reviewStatus?: string;
}
export interface CatalogCollection {
    id: string;
    name: string;
    products: CatalogProduct[];
}
export interface ProductInput {
    name?: string;
    description?: string;
    retailerId?: string;
    url?: string;
    currency?: string;
    price?: number;
    isHidden?: boolean;
    imageUrls?: string[];
}
export interface OrderDetails {
    price: {
        total: number;
        currency?: string;
    };
    products: {
        id: string;
        name?: string;
        imageUrl?: string;
        price?: number;
        currency?: string;
        quantity?: number;
    }[];
}
export declare class BusinessService implements DomainService {
    private readonly bus?;
    readonly name = "business";
    private readonly iq;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    getCatalog(jid: string, limit?: number, cursor?: string): Promise<{
        products: CatalogProduct[];
        nextPageCursor?: string;
    }>;
    getCollections(jid: string, limit?: number): Promise<{
        collections: CatalogCollection[];
    }>;
    createProduct(product: ProductInput): Promise<CatalogProduct>;
    updateProduct(productId: string, product: ProductInput): Promise<CatalogProduct>;
    deleteProduct(productIds: string[]): Promise<{
        deleted: number;
    }>;
    getOrderDetails(orderId: string, token?: string): Promise<OrderDetails>;
    /**
     * Cover photo update. The caller supplies a ready-to-use directPath
     * (or upload id) so this service does not depend on the media
     * upload pipeline; the stanza is the recorded 'w:biz' delta shape.
     */
    updateCoverPhoto(jid: string, directPath: string): Promise<void>;
    removeCoverPhoto(jid: string, photoId: string): Promise<void>;
}
//# sourceMappingURL=business.d.ts.map